// Unit test: call network-quality policy (classification, hysteresis, stats parsing, relay data-saver).
import { classify, QualityController, sampleFromStats, VIDEO_PROFILES, effectiveVideoProfile, RELAY_VIDEO_CAP } from '../src/webrtc/networkQuality.js';
let pass = 0, fail = 0;
const t = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
// classification
t('healthy link = good', classify({ rttMs: 60, loss: 0, availKbps: 3000 }) === 'good');
t('350ms+ rtt = fair', classify({ rttMs: 400, loss: 0 }) === 'fair');
t('5% loss = fair', classify({ rttMs: 80, loss: 0.05 }) === 'fair');
t('12% loss = poor', classify({ rttMs: 80, loss: 0.12 }) === 'poor');
t('800ms rtt = poor', classify({ rttMs: 800, loss: 0 }) === 'poor');
t('25% loss = critical', classify({ rttMs: 80, loss: 0.25 }) === 'critical');
t('2g-like bandwidth (80kbps) = critical', classify({ rttMs: 100, loss: 0, availKbps: 80 }) === 'critical');
t('300kbps = fair', classify({ rttMs: 100, loss: 0, availKbps: 300 }) === 'fair');
t('worst metric wins', classify({ rttMs: 60, loss: 0.15, availKbps: 5000 }) === 'poor');
t('audio-only call ignores bandwidth estimate', classify({ rttMs: 60, loss: 0, availKbps: 50, hasVideo: false }) === 'good');
// hysteresis
let c = new QualityController();
t('one bad sample does not degrade', c.step('poor') === null && c.level === 'good');
t('second bad sample degrades', c.step('poor') === 'poor');
t('one good sample does not recover', c.step('good') === null && c.level === 'poor');
for (let i = 0; i < 3; i++) c.step('good');
t('4 good samples still not recovered', c.level === 'poor');
t('5th good sample recovers one step', c.step('good') === 'fair' && c.level === 'fair');
for (let i = 0; i < 4; i++) c.step('good');
t('recovers gradually to good', c.step('good') === 'good');
c = new QualityController(); c.step('critical'); c.step('critical');
t('critical reached after 2 samples', c.level === 'critical');
t('critical pauses video', VIDEO_PROFILES[c.level].active === false);
t('flapping good/poor never degrades', (() => { const k = new QualityController(); for (let i = 0; i < 10; i++) k.step(i % 2 ? 'good' : 'poor'); return k.level === 'good'; })());
t('profiles shrink monotonically', VIDEO_PROFILES.good.maxBitrate > VIDEO_PROFILES.fair.maxBitrate && VIDEO_PROFILES.fair.maxBitrate > VIDEO_PROFILES.poor.maxBitrate);
// stats parsing
const mk = (arr) => new Map(arr.map((s, i) => [String(i), s]));
const r1 = mk([{ type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.9, availableOutgoingBitrate: 150000 }, { type: 'remote-inbound-rtp', fractionLost: 0.02, roundTripTime: 0.8 }, { type: 'inbound-rtp', packetsLost: 10, packetsReceived: 400 }, { type: 'outbound-rtp', kind: 'video' }]);
const a = sampleFromStats(r1, null);
t('rtt parsed (max of pair/remote)', Math.round(a.sample.rttMs) === 900);
t('available bitrate parsed', Math.round(a.sample.availKbps) === 150);
t('video detected', a.sample.hasVideo === true);
const r2 = mk([{ type: 'inbound-rtp', packetsLost: 70, packetsReceived: 440 }]);
const b = sampleFromStats(r2, a.totals); // +60 lost, +40 received => 60% loss
t('incoming loss from deltas', b.sample.loss > 0.5);
const r3 = mk([{ type: 'inbound-rtp', packetsLost: 71, packetsReceived: 445 }]);
t('tiny sample ignored', sampleFromStats(r3, b.totals).sample.loss === 0);
// ---- relay data saver
const pairStat = (l, r) => ({ type: 'candidate-pair', id: 'P', nominated: true, state: 'succeeded', localCandidateId: l, remoteCandidateId: r, currentRoundTripTime: 0.05 });
const cand = (id, kind, candidateType) => ({ type: kind, id, candidateType });
const mk2 = (arr) => new Map(arr.map((s) => [s.id || Math.random().toString(), s]));
t('direct (host/srflx) path is not relay', sampleFromStats(mk2([pairStat('L', 'R'), cand('L', 'local-candidate', 'host'), cand('R', 'remote-candidate', 'srflx')]), null).sample.relay === false);
t('local relay candidate => relay', sampleFromStats(mk2([pairStat('L', 'R'), cand('L', 'local-candidate', 'relay'), cand('R', 'remote-candidate', 'srflx')]), null).sample.relay === true);
t('remote relay candidate => relay', sampleFromStats(mk2([pairStat('L', 'R'), cand('L', 'local-candidate', 'srflx'), cand('R', 'remote-candidate', 'relay')]), null).sample.relay === true);
t('no selected pair => not relay', sampleFromStats(mk2([cand('L', 'local-candidate', 'relay')]), null).sample.relay === false);
t('relay caps a good-quality video profile', (() => { const p = effectiveVideoProfile('good', true); return p.maxBitrate === RELAY_VIDEO_CAP.maxBitrate && p.maxFramerate <= 12 && p.scaleResolutionDownBy >= 2 && p.active; })());
t('direct path leaves profile untouched', effectiveVideoProfile('good', false).maxBitrate === VIDEO_PROFILES.good.maxBitrate);
t('relay never raises a lower profile', effectiveVideoProfile('poor', true).maxBitrate === Math.min(VIDEO_PROFILES.poor.maxBitrate, RELAY_VIDEO_CAP.maxBitrate));
t('relay keeps paused video paused', effectiveVideoProfile('critical', true).active === false);
t('relay cap is much lower than normal HD', RELAY_VIDEO_CAP.maxBitrate * 4 < VIDEO_PROFILES.good.maxBitrate);
console.log(`${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
