// 以合成動作序列測試：動作辨識、計次、應出現/不應出現的姿勢錯誤
import { generate, SCENARIOS } from './synth.js';
import { Analyzer } from '../js/analyzer.js';
import { EX_BY_ID } from '../js/exercises.js';

const EXPECTED_REPS = 5;

function runScenario([name, ex, opts, yaw, expectEx, must, mustNot], { mode = 'auto', seed = 7 } = {}) {
  const locks = [];
  const faults = new Set();
  let reps = 0;
  let lastCoach = null;
  const an = new Analyzer({
    mode,
    onEvent: (e) => {
      if (e.type === 'lock') locks.push(e.exercise.id);
      if (e.type === 'fault') faults.add(e.rule.id);
      if (e.type === 'rep') { lastCoach = e.coach; for (const id of e.rep.faults) faults.add(id); }
    },
  });
  const frames = generate(ex, opts, { yaw, seed });
  for (const fr of frames) an.process(fr.result, fr.t);
  an.finish();
  reps = an.sets.reduce((s, x) => s + x.reps, 0);
  const lockedOk = locks.length > 0 && locks.every((id) => id === expectEx);
  const repsOk = Math.abs(reps - EXPECTED_REPS) <= 1;
  const missing = must.filter((id) => !faults.has(id));
  const unexpected = mustNot.filter((id) => faults.has(id));
  const pass = lockedOk && repsOk && !missing.length && !unexpected.length;
  return { name, pass, locks, reps, faults: [...faults], missing, unexpected, lastCoach };
}

const results = [];
for (const sc of SCENARIOS) results.push(runScenario(sc));
// 手動模式也測一次
results.push({ ...runScenario(['手動指定・深蹲', 'squat', {}, 45, 'squat', [], ['depth']], { mode: 'squat' }), name: '手動指定・深蹲' });
// 不同雜訊種子的穩定性
for (const seed of [11, 23]) {
  for (const sc of SCENARIOS.filter((s) => s[6].length)) {
    results.push({ ...runScenario(sc, { seed }), name: `${sc[0]} (seed ${seed})` });
  }
}

const passed = results.filter((r) => r.pass).length;
document.title = `${passed === results.length ? 'PASS' : 'FAIL'} ${passed}/${results.length}`;
const rows = results.map((r) =>
  `<tr class="${r.pass ? 'ok' : 'bad'}"><td>${r.pass ? '✅' : '❌'}</td><td>${r.name}</td><td>${r.locks.map((id) => EX_BY_ID[id]?.name || id).join('→') || '（未鎖定）'}</td>` +
  `<td>${r.reps}</td><td>${r.faults.join(', ')}</td><td>${r.missing.join(', ')}</td><td>${r.unexpected.join(', ')}</td></tr>`).join('');
document.body.innerHTML = `<h1>${document.title}</h1><table border="1" cellpadding="4"><tr><th></th><th>情境</th><th>辨識</th><th>次數</th><th>偵測到的錯誤</th><th>缺少</th><th>誤報</th></tr>${rows}</table>`;
const pre = document.createElement('pre');
pre.id = 'result';
pre.textContent = JSON.stringify(results.map(({ lastCoach, ...r }) => r));
document.body.append(pre);
