'use strict';

/**
 * ふわっち（Whowatch）エンコーダ既定値・上限ポリシー。
 *
 * 初期状態は公式通常モード（「配信ソフト」/ 720p20）の推奨値で固定し、
 * 利用者が変更したい場合も「規定値＝上限」として超過をクランプする。
 */

const ALLOWED_VIDEO_ENCODERS = Object.freeze([
  'obs_nvenc_h264_tex',
  'obs_x264'
]);

const ALLOWED_PRESETS = Object.freeze([
  'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7',
  'ultrafast', 'superfast', 'veryfast', 'faster', 'fast'
]);

const ALLOWED_AUDIO_ENCODERS = Object.freeze([
  'ffmpeg_aac'
]);

const ENCODER_LIMITS = Object.freeze({
  width: Object.freeze({ min: 320, max: 1280 }),
  height: Object.freeze({ min: 180, max: 720 }),
  fps: Object.freeze({ min: 10, max: 20 }),
  bitrateKbps: Object.freeze({ min: 300, max: 1800 }),
  keyintSec: Object.freeze({ min: 2, max: 2 }),
  bf: Object.freeze({ min: 0, max: 0 }),
  rateControl: 'CBR',
  audioBitrateKbps: Object.freeze({ min: 64, max: 192 }),
  audioSampleRate: 48000,
  audioChannels: 2
});

const DEFAULT_ENCODER_PROFILE = Object.freeze({
  mode: 'standard-20fps',
  videoEncoder: 'obs_nvenc_h264_tex',
  width: 1280,
  height: 720,
  fps: 20,
  rateControl: 'CBR',
  bitrateKbps: 1800,
  keyintSec: 2,
  bf: 0,
  preset: 'p4',
  tune: 'll',
  lookahead: false,
  multipass: 'disabled',
  audioEncoder: 'ffmpeg_aac',
  audioBitrateKbps: 192,
  audioSampleRate: 48000,
  audioChannels: 2
});

function toFiniteInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(n);
}

function clampField(raw, field, clampedFields) {
  const rule = ENCODER_LIMITS[field];
  const fallback = DEFAULT_ENCODER_PROFILE[field];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = toFiniteInt(raw, fallback);
  if (n > rule.max) {
    clampedFields.push({ field, requested: n, applied: rule.max, reason: 'max-limit' });
    return rule.max;
  }
  if (n < rule.min) {
    clampedFields.push({ field, requested: n, applied: rule.min, reason: 'min-limit' });
    return rule.min;
  }
  return n;
}

function clampEncoderProfile(input) {
  const src = input && typeof input === 'object' ? input : {};
  const clampedFields = [];

  let videoEncoder = DEFAULT_ENCODER_PROFILE.videoEncoder;
  if (typeof src.videoEncoder === 'string' && src.videoEncoder.trim()) {
    const candidate = src.videoEncoder.trim();
    if (ALLOWED_VIDEO_ENCODERS.includes(candidate)) {
      videoEncoder = candidate;
    } else {
      clampedFields.push({
        field: 'videoEncoder',
        requested: candidate,
        applied: DEFAULT_ENCODER_PROFILE.videoEncoder,
        reason: 'not-allowed'
      });
    }
  }

  let preset = videoEncoder === 'obs_x264' ? 'veryfast' : DEFAULT_ENCODER_PROFILE.preset;
  if (typeof src.preset === 'string' && src.preset.trim()) {
    const candidate = src.preset.trim();
    if (ALLOWED_PRESETS.includes(candidate)) {
      preset = candidate;
    } else {
      clampedFields.push({
        field: 'preset',
        requested: candidate,
        applied: preset,
        reason: 'not-allowed'
      });
    }
  }

  let rateControl = ENCODER_LIMITS.rateControl;
  if (typeof src.rateControl === 'string' && src.rateControl.trim() && src.rateControl.trim().toUpperCase() !== ENCODER_LIMITS.rateControl) {
    clampedFields.push({
      field: 'rateControl',
      requested: src.rateControl.trim(),
      applied: ENCODER_LIMITS.rateControl,
      reason: 'locked'
    });
  }

  let audioEncoder = DEFAULT_ENCODER_PROFILE.audioEncoder;
  if (typeof src.audioEncoder === 'string' && src.audioEncoder.trim() && !ALLOWED_AUDIO_ENCODERS.includes(src.audioEncoder.trim())) {
    clampedFields.push({
      field: 'audioEncoder',
      requested: src.audioEncoder.trim(),
      applied: DEFAULT_ENCODER_PROFILE.audioEncoder,
      reason: 'not-allowed'
    });
  }

  const profile = {
    mode: 'standard-20fps',
    videoEncoder,
    width: clampField(src.width, 'width', clampedFields),
    height: clampField(src.height, 'height', clampedFields),
    fps: clampField(src.fps, 'fps', clampedFields),
    rateControl,
    bitrateKbps: clampField(src.bitrateKbps, 'bitrateKbps', clampedFields),
    keyintSec: clampField(src.keyintSec, 'keyintSec', clampedFields),
    bf: clampField(src.bf, 'bf', clampedFields),
    preset,
    tune: videoEncoder === 'obs_x264' ? 'zerolatency' : 'll',
    lookahead: false,
    multipass: 'disabled',
    audioEncoder,
    audioBitrateKbps: clampField(src.audioBitrateKbps, 'audioBitrateKbps', clampedFields),
    audioSampleRate: ENCODER_LIMITS.audioSampleRate,
    audioChannels: ENCODER_LIMITS.audioChannels
  };

  return { profile, clampedFields };
}

function getDefaultEncoderProfile() {
  return Object.assign({}, DEFAULT_ENCODER_PROFILE);
}

function toObsMultiRtmpParams(profileInput) {
  const { profile } = clampEncoderProfile(profileInput);
  const videoParams = profile.videoEncoder === 'obs_x264'
    ? {
        rate_control: profile.rateControl,
        bitrate: profile.bitrateKbps,
        keyint_sec: profile.keyintSec,
        preset: profile.preset,
        tune: 'zerolatency',
        x264opts: 'bframes=0 sliced-threads=0'
      }
    : {
        rate_control: profile.rateControl,
        bitrate: profile.bitrateKbps,
        keyint_sec: profile.keyintSec,
        preset: profile.preset,
        tune: 'll',
        lookahead: false,
        multipass: 'disabled',
        bf: 0
      };

  return {
    video: {
      encoder: profile.videoEncoder,
      resolution: profile.width + 'x' + profile.height,
      fps: profile.fps,
      param: videoParams
    },
    audio: {
      encoder: profile.audioEncoder,
      param: {
        bitrate: profile.audioBitrateKbps
      }
    }
  };
}

module.exports = {
  ALLOWED_VIDEO_ENCODERS,
  ALLOWED_AUDIO_ENCODERS,
  ENCODER_LIMITS,
  DEFAULT_ENCODER_PROFILE,
  getDefaultEncoderProfile,
  clampEncoderProfile,
  toObsMultiRtmpParams
};
