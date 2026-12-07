'use strict';

const express = require('express');
const { b64e, b64d, getBaseUrl, isStreamVsmovPlaylist, isStreamVsmovPngSegment, findMpegTsOffset } = require('./hls-proxy');
const { CONFIG } = require('./config');
const { cached } = require('./utils');

const MAX_SUBTITLE_BYTES = 512 * 1024;
const TS_PACKET_BYTES = 188;
const TS_TIMING_PROBE_BYTES = 128 * 1024;
const router = express.Router();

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

function fetchPhim4k(url, headers = {}) {
  return fetch(url, {
    headers: { 'User-Agent': CONFIG.userAgent, Referer: 'https://vsmov.com/', ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(CONFIG.streamTimeout)
  });
}

async function readWebvtt(target) {
  const response = await fetchPhim4k(target);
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
  const text = Buffer.concat(buffers, size).toString('utf8').trimStart();
  return text.startsWith('WEBVTT') ? text : null;
}

function getWebvtt(target) {
  return cached(`p4k:vtt:${target}`, 10 * 60 * 1000, () => readWebvtt(target));
}

async function phim4kSubtitleRoute(req, res) {
  const target = b64d(req.params.track);
  if (!isPhim4kTrack(target)) return res.status(400).end();
  const text = await getWebvtt(target);
  const srt = text && webvttToSrt(text);
  if (!srt) return res.status(502).end();
  res.set('Content-Type', 'application/x-subrip; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(srt);
}

function isMatchingVideoAndSubtitle(video, subtitle) {
  if (!isStreamVsmovPlaylist(video) || !isPhim4kTrack(subtitle)) return false;
  const videoAsset = new URL(video).pathname.match(/^\/stream\/([\da-f-]{36})\/master\.m3u8$/i)?.[1];
  const subtitleAsset = new URL(subtitle).pathname.split('/')[2];
  return videoAsset === subtitleAsset;
}

function getPhim4kHlsStream(stream, proxied, base) {
  const vietnamese = stream.subtitles?.find((track) => track.lang === 'vie');
  if (stream === proxied || !isMatchingVideoAndSubtitle(stream.url, vietnamese?.url)) return null;
  return {
    ...proxied,
    name: 'Phim4K Mobile\nHD · Vietsub',
    title: `${proxied.title} • Phụ đề HLS`,
    url: `${base}/phim4k/hls/${b64e(stream.url)}/${b64e(vietnamese.url)}/master.m3u8`,
    subtitles: undefined,
    behaviorHints: { ...proxied.behaviorHints, bingeGroup: `${proxied.behaviorHints?.bingeGroup || 'phim4k'}-mobile` }
  };
}

function readInitialPts(bytes) {
  const start = findMpegTsOffset(bytes);
  if (start < 0) return null;
  let audio, video;
  for (let i = start; i + TS_PACKET_BYTES <= bytes.length; i += TS_PACKET_BYTES) {
    if (bytes[i] !== 0x47 || !(bytes[i + 1] & 0x40) || !(bytes[i + 3] & 0x10)) continue;
    const payload = i + 4 + ((bytes[i + 3] & 0x20) ? 1 + bytes[i + 4] : 0);
    if (payload + 14 > i + TS_PACKET_BYTES || bytes.readUIntBE(payload, 3) !== 1 || !(bytes[payload + 7] & 0x80)) continue;
    const id = bytes[payload + 3];
    const a = payload + 9;
    const pts = (bytes[a] & 14) * 2 ** 29 + bytes[a + 1] * 2 ** 22 +
      (bytes[a + 2] & 254) * 2 ** 14 + bytes[a + 3] * 2 ** 7 + (bytes[a + 4] >> 1);
    if (id >= 0xc0 && id <= 0xdf && audio === undefined) audio = pts;
    if (id >= 0xe0 && id <= 0xef && video === undefined) video = pts;
    if (audio !== undefined && video !== undefined) return Math.min(audio, video);
  }
  return audio ?? video ?? null;
}

async function getTimeline(video) {
  return cached(`p4k:timeline:${video}`, 10 * 60 * 1000, async () => {
    const response = await fetchPhim4k(video);
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const playlist = await response.text();
    const duration = [...playlist.matchAll(/^#EXTINF:([\d.]+),/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
    const first = playlist.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#'));
    if (!duration || !first || !playlist.includes('#EXT-X-ENDLIST')) return null;
    const segment = new URL(first, video).href;
    if (!isStreamVsmovPngSegment(segment)) return null;

    const probe = await fetchPhim4k(segment, { Range: `bytes=0-${TS_TIMING_PROBE_BYTES - 1}` });
    if (!probe.ok || !probe.body) {
      await probe.body?.cancel();
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of probe.body) {
      const bytes = chunk.subarray(0, TS_TIMING_PROBE_BYTES - size);
      chunks.push(bytes);
      size += bytes.length;
      if (size >= TS_TIMING_PROBE_BYTES) break;
    }
    const pts = readInitialPts(Buffer.concat(chunks, size));
    return pts === null ? null : { duration, pts };
  });
}

router.get('/phim4k/hls/:video/:subtitle/:file', async (req, res) => {
  const video = b64d(req.params.video);
  const subtitle = b64d(req.params.subtitle);
  if (!isMatchingVideoAndSubtitle(video, subtitle)) return res.status(400).end();

  const base = getBaseUrl(req);
  const root = `${base}/phim4k/hls/${req.params.video}/${req.params.subtitle}`;
  const file = req.params.file;
  if (file === 'master.m3u8') {
    const media = `${base}/hls/manifest.m3u8?url=${req.params.video}&ref=${b64e('https://vsmov.com/')}`;
    return res.type('application/vnd.apple.mpegurl').send([
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="vi",NAME="Tiếng Việt (HLS)",LANGUAGE="vi",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${root}/subtitles.m3u8"`,
      '#EXT-X-STREAM-INF:BANDWIDTH=8000000,SUBTITLES="vi"',
      media,
      ''
    ].join('\n'));
  }
  if (file !== 'subtitles.m3u8' && file !== 'vi.vtt') return res.status(404).end();

  const timeline = await getTimeline(video);
  if (!timeline) return res.status(502).end();
  if (file === 'subtitles.m3u8') {
    return res.type('application/vnd.apple.mpegurl').send([
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-TARGETDURATION:${Math.ceil(timeline.duration)}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      `#EXTINF:${timeline.duration.toFixed(3)},`,
      `${root}/vi.vtt`,
      '#EXT-X-ENDLIST',
      ''
    ].join('\n'));
  }

  const text = await getWebvtt(subtitle);
  if (!text) return res.status(502).end();
  const vtt = text.replace(/^X-TIMESTAMP-MAP=[^\n]*\n/gm, '').replace(/^WEBVTT[^\n]*\n/, `WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${timeline.pts}\n`);
  res.set('Cache-Control', 'public, max-age=300');
  return res.type('text/vtt').send(vtt);
});

module.exports = { getPhim4kSubtitle, phim4kSubtitleRoute, getPhim4kHlsStream, phim4kHlsRouter: router };
