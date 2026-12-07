'use strict';

const { b64e, b64d } = require('./hls-proxy');
const { CONFIG } = require('./config');
const { cached } = require('./utils');

const MAX_SUBTITLE_BYTES = 512 * 1024;

function isPhim4kTrack(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /^v\d+\.streamvsmov\.com$/.test(url.hostname) &&
      /^\/video\/[0-9a-f-]{36}\/subtitle\/[\w.-]+\.vtt$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function srtTime(timestamp) {
  const hours = timestamp.split(':').length === 2 ? `00:${timestamp}` : timestamp;
  return hours.replace('.', ',');
}

function webvttToSrt(webvtt) {
  const text = webvtt.replace(/\r\n?/g, '\n').trim();
  if (!/^WEBVTT(?:[ \t].*)?(?:\n|$)/.test(text)) return '';
  const time = /^(\d{2,}:)?\d{2}:\d{2}\.\d{3} --> (\d{2,}:)?\d{2}:\d{2}\.\d{3}(?:[ \t].*)?$/;
  const blocks = [];
  for (const block of text.split(/\n[ \t]*\n+/).slice(1)) {
    if (/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block)) continue;
    const lines = block.split('\n');
    const timing = lines.findIndex((line, index) => index <= 1 && time.test(line));
    if (timing === -1 || timing === lines.length - 1) continue;
    const [start, , end] = lines[timing].split(/[ \t]+/);
    blocks.push(`${blocks.length + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${lines.slice(timing + 1).join('\n')}`);
  }
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

function getPhim4kSubtitle(track, base) {
  if (!isPhim4kTrack(track?.url)) return null;
  return {
    id: `${track.id}:srt`,
    lang: track.lang,
    label: 'Tiếng Việt · Phim4K',
    url: `${base}/phim4k/subtitle/${b64e(track.url)}.srt`
  };
}

async function fetchSrt(target) {
  const response = await fetch(target, {
    headers: { 'User-Agent': CONFIG.userAgent },
    redirect: 'error',
    signal: AbortSignal.timeout(CONFIG.streamTimeout)
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const buffers = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_SUBTITLE_BYTES) return null;
    buffers.push(chunk);
  }
  return webvttToSrt(Buffer.concat(buffers, size).toString('utf8')) || null;
}

async function phim4kSubtitleRoute(req, res) {
  const target = b64d(req.params.track);
  if (!isPhim4kTrack(target)) return res.status(400).end();
  const srt = await cached(`p4k:srt:${target}`, 10 * 60 * 1000, () => fetchSrt(target));
  if (!srt) return res.status(502).end();
  res.set('Content-Type', 'application/x-subrip; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(srt);
}

module.exports = { getPhim4kSubtitle, phim4kSubtitleRoute };
