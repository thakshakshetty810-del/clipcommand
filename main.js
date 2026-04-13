const express = require('express');
const multer = require('multer');
const cors = require('cors');
const { exec } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'outputs');
[UPLOAD_DIR, OUTPUT_DIR].forEach(d => !fs.existsSync(d) && fs.mkdirSync(d, { recursive: true }));

app.use(cors());
app.use(express.json());
app.use(express.static('public'));
app.use('/outputs', express.static(OUTPUT_DIR));
app.use('/uploads', express.static(UPLOAD_DIR));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } });

app.get('/health', (req, res) => res.json({ status: 'ok', message: 'ClipCommand V2 Live!' }));

app.post('/upload', upload.fields([{ name: 'video' }, { name: 'audio' }]), (req, res) => {
  const video = req.files?.video?.[0];
  const audio = req.files?.audio?.[0];
  if (!video) return res.status(400).json({ error: 'No video uploaded' });
  res.json({
    videoId: video.filename,
    videoPath: `/uploads/${video.filename}`,
    audioId: audio?.filename || null,
    audioPath: audio ? `/uploads/${audio.filename}` : null,
    message: 'Uploaded!'
  });
});

function toSeconds(t) {
  if (!t) return 0;
  if (!isNaN(t)) return parseFloat(t);
  const p = t.split(':').map(Number);
  if (p.length === 2) return p[0] * 60 + p[1];
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  return 0;
}

function buildFFmpegCmd(inputPath, audioPath, operations, outputPath) {
  let vf = [], af = [], extraIn = '';
  let trimSS = null, trimTO = null;
  const outputOpts = '-c:v libx264 -preset fast -crf 23 -c:a aac -movflags +faststart';

  for (const op of operations) {
    const p = op.params || {};
    switch (op.type) {
      case 'trim':
        trimSS = p.start || '00:00';
        trimTO = p.end;
        break;
      case 'cut':
        vf.push(`select='not(between(t,${toSeconds(p.from)},${toSeconds(p.to)}))',setpts=N/FRAME_RATE/TB`);
        af.push(`aselect='not(between(t,${toSeconds(p.from)},${toSeconds(p.to)}))',asetpts=N/SR/TB`);
        break;
      case 'speed':
        const spf = Math.min(Math.max(p.factor || 2, 0.25), 8);
        vf.push(`setpts=${(1/spf).toFixed(4)}*PTS`);
        af.push(`atempo=${Math.min(Math.max(spf, 0.5), 2.0)}`);
        break;
      case 'slowmo':
        const slf = p.factor || 0.5;
        vf.push(`setpts=${(1/slf).toFixed(4)}*PTS`);
        af.push(`atempo=${Math.max(slf, 0.5)}`);
        break;
      case 'reverse':
        vf.push('reverse');
        af.push('areverse');
        break;
      case 'crop':
        const ratios = {
          '9:16': 'crop=ih*9/16:ih:(iw-ih*9/16)/2:0',
          '1:1': 'crop=ih:ih:(iw-ih)/2:0',
          '4:3': 'crop=iw:iw*3/4:0:(ih-iw*3/4)/2',
          '16:9': 'crop=iw:iw*9/16:0:(ih-iw*9/16)/2'
        };
        if (ratios[p.ratio]) vf.push(ratios[p.ratio]);
        break;
      case 'rotate':
        const rots = { '90': 'transpose=1', '180': 'transpose=1,transpose=1', '270': 'transpose=2', 'flip': 'hflip', 'vflip': 'vflip' };
        if (rots[String(p.direction)]) vf.push(rots[String(p.direction)]);
        break;
      case 'filter':
        switch (p.name) {
          case 'cinematic': vf.push('colorchannelmixer=.3:.4:.3:0:.3:.4:.3:0:.3:.4:.3,curves=all=0/0 0.5/0.4 1/1'); break;
          case 'vintage': vf.push('curves=r=0/0.11 .42/.51 1/0.95:g=0/0 0.50/0.48 1/1:b=0/0.22 .49/.44 1/0.8,vignette'); break;
          case 'bw': vf.push('hue=s=0,curves=all=0/0 0.5/0.55 1/1'); break;
          case 'warm': vf.push('colorbalance=rs=.1:gs=-.05:bs=-.1:rm=.1:gm=0:bm=-.1'); break;
          case 'cool': vf.push('colorbalance=rs=-.1:gs=0:bs=.1:rm=-.05:gm=0:bm=.1'); break;
          case 'sharp': vf.push('unsharp=5:5:1.5:5:5:0.0'); break;
          case 'vignette': vf.push('vignette=PI/4'); break;
          case 'dramatic': vf.push('curves=all=0/0 0.3/0.2 0.7/0.8 1/1,colorbalance=rs=-.1:bs=.1'); break;
          case 'hdr': vf.push('eq=contrast=1.3:brightness=0.05:saturation=1.4,unsharp=5:5:0.8'); break;
          default: vf.push('eq=contrast=1.1:brightness=0.02:saturation=1.2');
        }
        break;
      case 'brightness': vf.push(`eq=brightness=${p.value || 0.1}`); break;
      case 'contrast': vf.push(`eq=contrast=${p.value || 1.2}`); break;
      case 'saturation': vf.push(`eq=saturation=${p.value || 1.3}`); break;
      case 'fade':
        if (p.type === 'in' || p.type === 'both') {
          vf.push(`fade=t=in:st=0:d=${p.duration || 1.5}`);
          af.push(`afade=t=in:st=0:d=${p.duration || 1.5}`);
        }
        if (p.type === 'out' || p.type === 'both') {
          vf.push(`fade=t=out:st=0:d=${p.duration || 1.5}`);
          af.push(`afade=t=out:st=0:d=${p.duration || 1.5}`);
        }
        break;
      case 'mute': af.push('volume=0'); break;
      case 'volume': af.push(`volume=${p.level || 1.5}`); break;
      case 'audio':
        switch (p.action) {
          case 'boost_bass': af.push('equalizer=f=100:t=o:w=100:g=6'); break;
          case 'normalize': af.push('loudnorm=I=-16:TP=-1.5:LRA=11'); break;
          case 'fade_in': af.push(`afade=t=in:st=0:d=${p.duration || 2}`); break;
          case 'fade_out': af.push(`afade=t=out:st=0:d=${p.duration || 2}`); break;
          case 'denoise': af.push('anlmdn'); break;
          default: af.push('loudnorm');
        }
        break;
    }
  }

  if (audioPath) { extraIn = `-i "${audioPath}"`; af = ['loudnorm']; }

  let cmd = 'ffmpeg -y';
  if (trimSS) cmd += ` -ss ${trimSS}`;
  if (trimTO) cmd += ` -to ${trimTO}`;
  cmd += ` -i "${inputPath}"`;
  if (extraIn) cmd += ` ${extraIn}`;
  if (vf.length) cmd += ` -vf "${vf.join(',')}"`;
  if (af.length) cmd += ` -af "${af.join(',')}"`;
  if (audioPath) cmd += ` -map 0:v -map 1:a`;
  cmd += ` ${outputOpts} "${outputPath}"`;
  return cmd;
}

app.post('/process', (req, res) => {
  const { videoId, audioId, operations } = req.body;
  if (!videoId || !operations?.length) return res.status(400).json({ error: 'Missing params' });

  const inputPath = path.join(UPLOAD_DIR, videoId);
  const audioPath = audioId ? path.join(UPLOAD_DIR, audioId) : null;
  const outputId = uuidv4() + '.mp4';
  const outputPath = path.join(OUTPUT_DIR, outputId);

  if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'Video not found' });

  const cmd = buildFFmpegCmd(inputPath, audioPath, operations, outputPath);
  console.log('FFmpeg:', cmd);

  exec(cmd, { timeout: 600000 }, (err, stdout, stderr) => {
    if (err) {
      console.error('FFmpeg error:', stderr);
      return res.status(500).json({ error: 'Processing failed', detail: stderr.slice(-300) });
    }
    res.json({ outputId, downloadUrl: `/outputs/${outputId}`, message: 'Done!' });
  });
});

app.post('/captions', (req, res) => {
  const { videoId, style, color, position, language } = req.body;
  if (!videoId) return res.status(400).json({ error: 'No videoId' });

  const inputPath = path.join(UPLOAD_DIR, videoId);
  const audioPath = path.join(UPLOAD_DIR, uuidv4() + '.wav');
  const srtPath = path.join(UPLOAD_DIR, uuidv4() + '.srt');
  const outputId = uuidv4() + '.mp4';
  const outputPath = path.join(OUTPUT_DIR, outputId);

  exec(`ffmpeg -y -i "${inputPath}" -ar 16000 -ac 1 "${audioPath}"`, (err) => {
    if (err) return res.status(500).json({ error: 'Audio extraction failed' });

    const lang = language || 'auto';
    const whisperCmd = `python3 -c "
import whisper
model = whisper.load_model('base')
result = model.transcribe('${audioPath}'${lang !== 'auto' ? `, language='${lang}'` : ''})
srt = ''
for i, s in enumerate(result['segments']):
    def fmt(t):
        h=int(t//3600);m=int((t%3600)//60);sec=t%60
        return f'{h:02d}:{m:02d}:{sec:06.3f}'.replace('.',',')
    srt += f\"{i+1}\\n{fmt(s['start'])} --> {fmt(s['end'])}\\n{s['text'].strip()}\\n\\n\"
open('${srtPath}','w').write(srt)
"`;

    exec(whisperCmd, { timeout: 300000 }, (err2) => {
      if (err2) return res.status(500).json({ error: 'Whisper transcription failed' });

      const fs2 = style === 'large' ? 22 : style === 'small' ? 14 : 18;
      const mv = position === 'top' ? 'MarginV=230' : 'MarginV=20';
      const subFilter = `subtitles='${srtPath}':force_style='FontName=Arial,FontSize=${fs2},PrimaryColour=&H00ffffff&,OutlineColour=&H00000000&,Outline=2,Bold=1,${mv}'`;

      exec(`ffmpeg -y -i "${inputPath}" -vf "${subFilter}" -c:v libx264 -preset fast -crf 23 -c:a aac "${outputPath}"`, { timeout: 600000 }, (err3) => {
        try { fs.unlinkSync(audioPath); fs.unlinkSync(srtPath); } catch(e) {}
        if (err3) return res.status(500).json({ error: 'Caption burn failed' });
        res.json({ outputId, downloadUrl: `/outputs/${outputId}`, message: 'Captions added!' });
      });
    });
  });
});

app.get('/download/:id', (req, res) => {
  const fp = path.join(OUTPUT_DIR, req.params.id);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'Not found' });
  res.download(fp, 'clipcommand_output.mp4');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎬 ClipCommand V2 running on port ${PORT}`);
});
