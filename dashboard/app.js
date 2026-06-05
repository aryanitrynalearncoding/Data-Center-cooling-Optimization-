/**
 * Dashboard metrics are computed server-side (simulation/metrics.py + runner.py).
 * Frontend displays payload fields only — no synthetic KPI generation.
 * See simulation/metrics.py for Metric Source Audit table.
 */

import { DataCenterScene } from './scene3d.js';

/** Chart.js and Socket.IO load as classic scripts — not visible inside ES modules. */
const ChartLib = window.Chart;
const ioConnect = window.io;

const C = { cyan: '#22d3ee', green: '#00e5a0', amber: '#f59e0b', red: '#ef4444', purple: '#7c3aed', blue: '#38bdf8' };
const ZONE_HEX = [C.blue, C.green, C.amber, C.cyan];
const MAX_HIST = 200;
const SHUTDOWN_STD = 2.5;

const state = {
  last: null,
  history: [],
  alerts: [],
  unread: 0,
  notifOpen: false,
  episodeActions: { reduce: 0, hold: 0, increase: 0 },
  scatterPts: [],
  renderQueued: false,
  pendingPayload: null,
  actionHistory: [],
  rewardHistory: [],
  episodeHistory: [],
  modelStats: null,
  forecastMeta: null,
};

let sceneOverview, sceneFull;
const charts = {};

function $(id) { return document.getElementById(id); }
function post(path, body) {
  return fetch(path, { method: 'POST', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); });
}
function get(path) {
  return fetch(path).then(r => {
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  });
}

function chartOpts(scales = true) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: { legend: { labels: { color: '#94a3b8', font: { size: 9 } } } },
    scales: scales ? {
      x: { ticks: { color: '#64748b', maxTicksLimit: 8 }, grid: { color: 'rgba(255,255,255,.04)' } },
      y: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,.04)' } },
    } : undefined,
  };
}

function mkChart(id, type, datasets, extra = {}) {
  if (!ChartLib) return null;
  const el = $(id);
  if (!el) {
    console.warn('mkChart: missing canvas #' + id);
    return null;
  }
  if (charts[id]) {
    charts[id].destroy();
    delete charts[id];
  }
  const ch = new ChartLib(el.getContext('2d'), {
    type, data: { labels: [], datasets }, options: { ...chartOpts(), ...extra },
  });
  charts[id] = ch;
  return ch;
}

function setChartData(ch, labels, datasetsData) {
  if (!ch) return;
  ch.data.labels = labels;
  datasetsData.forEach((data, i) => { if (ch.data.datasets[i]) ch.data.datasets[i].data = data; });
  ch.update('none');
}

function pushArr(arr, v, max = MAX_HIST) {
  arr.push(v);
  while (arr.length > max) arr.shift();
}

function flashEl(el) {
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

function toCelsius(tStd) { return 24 + tStd * 5; }

function zoneCelsius(temps) {
  return (temps || []).map(t => toCelsius(t));
}

function initCharts() {
  mkChart('chartTempOv', 'line', [
    { label: 'Avg', data: [], borderColor: C.cyan, backgroundColor: 'rgba(34,211,238,.1)', fill: true, tension: .35, pointRadius: 0 },
    { label: 'Target', data: [], borderColor: C.green, borderDash: [4, 4], pointRadius: 0 },
  ]);
  mkChart('chartEnergyOv', 'line', [
    { label: 'RL Energy', data: [], borderColor: C.cyan, pointRadius: 0, tension: 0.3 },
    { label: 'Baseline', data: [], borderColor: C.red, borderDash: [4, 4], pointRadius: 0 },
    { label: 'Saved', data: [], borderColor: C.green, backgroundColor: 'rgba(0,229,160,.15)', fill: true, pointRadius: 0 },
  ]);
  mkChart('chartPredOv', 'line', [
    { label: 'Predicted °C', data: [], borderColor: C.amber, borderDash: [5, 4], tension: .35, pointRadius: 3 },
  ]);
  mkChart('chartPredBand', 'line', [
    { label: 'Pred', data: [], borderColor: C.amber, fill: false, tension: .35 },
    { label: 'Upper', data: [], borderColor: 'rgba(245,158,11,.3)', borderDash: [2, 2], pointRadius: 0 },
    { label: 'Lower', data: [], borderColor: 'rgba(245,158,11,.3)', borderDash: [2, 2], pointRadius: 0 },
  ]);
  mkChart('chartFeatImp', 'bar', [
    { label: 'Importance', data: [], backgroundColor: C.cyan },
  ], { indexAxis: 'y' });
  mkChart('chartEnCum', 'line', [
    { label: 'kWh', data: [], borderColor: C.amber, fill: true, backgroundColor: 'rgba(245,158,11,.1)', pointRadius: 0 },
  ]);
  mkChart('chartEnDonut', 'doughnut', [
    { data: [0, 0, 0, 0], backgroundColor: ZONE_HEX, borderWidth: 0 },
  ], { scales: undefined, cutout: '60%', plugins: { legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 9 } } } } });
  if (charts.chartEnDonut) charts.chartEnDonut.data.labels = ['Zone A', 'Zone B', 'Zone C', 'Zone D'];
  mkChart('chartEnCompare', 'line', [
    { label: 'RL', data: [], borderColor: C.green, pointRadius: 0, tension: 0.3, fill: false },
    { label: 'Baseline', data: [], borderColor: C.red, pointRadius: 0, tension: 0.3, fill: '-1', backgroundColor: 'rgba(0,229,160,0.1)' },
  ], { scales: { x: { ticks: { color: '#94a3b8' } }, y: { ticks: { color: '#94a3b8' }, title: { display: true, text: 'kWh', color: '#64748b' } } } });
  /* chartScatter is created in buildModelAgentCards() only */
}

const chartBoxOpts = { responsive: true, maintainAspectRatio: false, animation: false };

function initAnalyticsCharts() {
  mkChart('chartAnEnergySaved', 'line', [
    { label: 'RL Energy', data: [], borderColor: C.cyan, pointRadius: 0, tension: 0.3 },
    { label: 'Baseline', data: [], borderColor: 'rgba(239,68,68,.7)', pointRadius: 0, tension: 0.3 },
    { label: 'Energy Saved', data: [], borderColor: C.green, backgroundColor: 'rgba(0,229,160,.2)', fill: true, pointRadius: 0 },
  ], chartBoxOpts);
  mkChart('chartAnEffTrend', 'line', [
    { label: 'Efficiency Score', data: [], borderColor: C.purple, pointRadius: 0, tension: 0.35 },
  ], chartBoxOpts);
  mkChart('chartAnModelScatter', 'scatter', [
    { label: 'Actual vs Pred', data: [], backgroundColor: C.cyan, pointRadius: 3 },
    { label: 'Ideal', data: [{ x: -2, y: -2 }, { x: 2, y: 2 }], type: 'line', borderColor: C.green, pointRadius: 0, borderDash: [4, 4] },
  ], { ...chartBoxOpts, plugins: { legend: { display: false } } });
  mkChart('chartAnRlReward', 'line', [
    { label: 'Reward', data: [], borderColor: C.green, pointRadius: 0, tension: 0.2 },
    { label: 'MA(10)', data: [], borderColor: C.amber, borderDash: [4, 4], pointRadius: 0, tension: 0.3 },
  ], chartBoxOpts);
  mkChart('chartAnZoneHeat', 'bar', [
    { label: 'Temp', data: [], backgroundColor: C.cyan },
    { label: 'Cooling %', data: [], backgroundColor: C.blue },
    { label: 'Efficiency', data: [], backgroundColor: C.green },
  ], {
    ...chartBoxOpts,
    scales: {
      x: { stacked: false, ticks: { color: '#94a3b8' } },
      y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,.04)' } },
    },
  });
  if (charts.chartAnZoneHeat) charts.chartAnZoneHeat.data.labels = ['Zone A', 'Zone B', 'Zone C', 'Zone D'];
}

function initPredictionsCharts() {
  mkChart('chartPredForecast', 'line', [
    { label: 'Forecast °C', data: [], borderColor: C.amber, tension: 0.35, pointRadius: 4, spanGaps: true },
    { label: 'Upper', data: [], borderColor: 'rgba(245,158,11,.25)', borderDash: [3, 3], pointRadius: 0, fill: false, spanGaps: true },
    { label: 'Lower', data: [], borderColor: 'rgba(245,158,11,.25)', borderDash: [3, 3], pointRadius: 0, spanGaps: true },
    { label: 'Actual', data: [], borderColor: C.cyan, pointRadius: 6, pointHoverRadius: 8, spanGaps: true },
  ], chartBoxOpts);
  mkChart('chartPredRisk', 'doughnut', [
    { data: [0, 0, 0], backgroundColor: [C.red, C.green, C.blue], borderWidth: 0 },
  ], { ...chartBoxOpts, scales: undefined, cutout: '55%', plugins: { legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 9 } } } } });
  if (charts.chartPredRisk) charts.chartPredRisk.data.labels = ['Overheat', 'Safe', 'Overcool'];
}

function energySavedFrom(d) {
  if (d.energy_saved != null) return d.energy_saved;
  return 0;
}

function co2Factor() {
  return state.modelStats?.co2_kg_per_kwh ?? state.last?.co2_kg_per_kwh ?? 0.233;
}

function movingAvg(arr, w = 10) {
  return arr.map((_, i) => {
    const sl = arr.slice(Math.max(0, i - w + 1), i + 1);
    return sl.reduce((a, b) => a + b, 0) / sl.length;
  });
}

function computeModelErrors(hist) {
  const errs = hist.map(h => Math.abs(h.T_current - h.T_next_predicted));
  const mae = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : 0;
  const rmse = errs.length ? Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length) : 0;
  return { mae, rmse, errs };
}

function coolingEffFrom(d) {
  return d.cooling_efficiency ?? d.efficiency ?? 0;
}

function effRating(score) {
  if (score >= 75) return 'Excellent';
  if (score >= 50) return 'Good';
  if (score >= 30) return 'Average';
  return 'Poor';
}

function buildOverviewExtras() {
  $('systemHealthCard').innerHTML = `
    <h3 class="panel-h">System Health</h3>
    <div class="kpi-val health-ok" id="healthStatus">Healthy</div>
    <small id="healthDetail" style="color:#94a3b8">All zones within limits</small>`;
  $('quickInsightCard').innerHTML = `
    <h3 class="panel-h">Quick Insight</h3>
    <p class="insight-text" id="quickInsightText">Awaiting live simulation data…</p>`;
}

function predToCelsius(tStd) {
  const scale = state.modelStats?.display_temp_scale ?? 5;
  const mean = state.modelStats?.display_target_c ?? 24;
  return tStd * scale + mean;
}

function updateEnergyPage(d) {
  const hist = state.history;
  if (hist.length && charts.chartEnCum) {
    const labels = hist.map((_, i) => i);
    setChartData(charts.chartEnCum, labels, [hist.map(h => h.cumulative_energy)]);
  }
  if (d && charts.chartEnDonut) {
    const zc = d.zone_cooling || [0, 0, 0, 0];
    const total = zc.reduce((a, b) => a + b, 0) || 1;
    charts.chartEnDonut.data.datasets[0].data = zc.map(v => (v / total) * 100);
    charts.chartEnDonut.update('none');
  }
  const ep = state.episodeHistory;
  if (!ep.length) return;
  const labels = ep.map(h => h.step);
  const rlEnergy = ep.map(h => h.energy);
  const baseEnergy = ep.map(h => h.baseline_energy ?? 0);
  if (charts.chartEnCompare) {
    setChartData(charts.chartEnCompare, labels, [rlEnergy, baseEnergy]);
  }
  const rlCum = rlEnergy.reduce((a, b) => a + b, 0);
  const baseCum = baseEnergy.reduce((a, b) => a + b, 0);
  const co2Saved = Math.max(0, (baseCum - rlCum) * co2Factor());
  const co2m = $('co2MeterVal');
  if (co2m) co2m.textContent = `${co2Saved.toFixed(1)} kg`;
  const co2b = $('co2MeterBar');
  if (co2b) co2b.style.width = `${Math.min(100, co2Saved * 8)}%`;
}

async function syncEpisodeHistory() {
  try {
    const ep = await get('/api/episode_history');
    state.episodeHistory = Array.isArray(ep) ? ep.map(h => ({
      step: h.step,
      energy: h.energy ?? Math.abs(h.P_ac || 0) * (state.modelStats?.energy_scale ?? 0.1),
      baseline_energy: h.baseline_energy_step ?? h.baseline_energy ?? 0,
    })) : [];
    if (state.last) updateEnergyPage(state.last);
  } catch (e) {
    console.error('syncEpisodeHistory', e);
  }
}

function trackEpisodeStep(d) {
  if (d.step == null || d.energy == null) return;
  const ep = state.episodeHistory;
  if (ep.length && d.step < ep[ep.length - 1].step) {
    state.episodeHistory = [];
  }
  const entry = {
    step: d.step,
    energy: d.energy,
    baseline_energy: d.baseline_energy_step ?? 0,
  };
  const last = state.episodeHistory[state.episodeHistory.length - 1];
  if (last && last.step === d.step) {
    Object.assign(last, entry);
  } else {
    state.episodeHistory.push(entry);
  }
}

function policyLabel(st) {
  if (st === 'RUNNING') return 'ACTIVE';
  if (st === 'SAFE_MODE') return 'SAFE MODE';
  if (st === 'EMERGENCY') return 'EMERGENCY';
  return 'STOPPED';
}

async function syncServerState() {
  const st = await get('/api/status');
  setSystemUI(st.state);
  if (st.state === 'EMERGENCY' && st.shutdown) showEmergency(st.shutdown);
  return st;
}

async function ensureSimulationRunning() {
  let st = await syncServerState();
  if (st.state === 'STOPPED') {
    await post('/api/start');
    st = await get('/api/status');
    setSystemUI(st.state);
  }
  return st;
}

async function resumeSystem() {
  const r = await post('/api/resume');
  hideEmergency();
  setSystemUI(r.state || 'RUNNING');
  await syncHistory();
  return r;
}

function updateOverviewExtras(d) {
  const target = d.T_target || 0;
  const err = d.T_current - target;
  const saved = energySavedFrom(d);
  const pct = d.savings_percent != null ? d.savings_percent : (d.baseline_energy > 0 ? (saved / d.baseline_energy) * 100 : 0);

  $('kpiEnergySaved').textContent = `${saved.toFixed(3)} kWh`;
  $('kpiSavingsPct').textContent = `${pct.toFixed(1)}% saved`;

  const hs = $('healthStatus');
  const hd = $('healthDetail');
  const crit = state.alerts.some(a => a.level === 'CRITICAL' || a.level === 'EMERGENCY');
  const warn = state.alerts.some(a => a.level === 'WARNING') || Math.abs(err) > 1.0;
  if (crit) {
    hs.textContent = 'Critical'; hs.className = 'kpi-val health-crit';
    hd.textContent = 'Immediate attention required';
  } else if (warn) {
    hs.textContent = 'Warning'; hs.className = 'kpi-val health-warn';
    hd.textContent = 'Temperature or alerts need review';
  } else {
    hs.textContent = 'Healthy'; hs.className = 'kpi-val health-ok';
    hd.textContent = `Avg ${d.T_celsius}°C · ${coolingEffFrom(d).toFixed(1)}% cooling efficiency`;
  }

  const targetC = d.T_target_celsius ?? predToCelsius(d.T_target || 0);
  $('quickInsightText').textContent =
    `Rule-based baseline vs PPO: ${pct.toFixed(1)}% energy saved (${saved.toFixed(3)} kWh) ` +
    `at ${d.T_celsius}°C (target ${targetC.toFixed(1)}°C). ${d.agent_decision}.`;

  const labels = state.history.map((_, i) => i);
  const rl = state.history.map(h => h.cumulative_energy);
  const base = state.history.map(h => h.baseline_energy ?? 0);
  const savedArr = state.history.map(h => energySavedFrom(h));
  if (charts.chartEnergyOv) {
    setChartData(charts.chartEnergyOv, labels, [rl, base, savedArr]);
  }
}

function updateAnalyticsPage(d) {
  const hist = state.history;
  if (!hist.length) return;
  const labels = hist.map((_, i) => i);
  const rlE = hist.map(h => h.cumulative_energy);
  const baseE = hist.map(h => h.baseline_energy ?? 0);
  const savedE = hist.map(h => energySavedFrom(h));

  if (charts.chartAnEnergySaved) {
    setChartData(charts.chartAnEnergySaved, labels, [rlE, baseE, savedE]);
  }

  const effScores = hist.map(h => coolingEffFrom(h));
  const curEff = coolingEffFrom(d);
  $('anEffGauge').innerHTML = `
    <div class="eff-rating">${effRating(curEff)}</div>
    <div>Score: <strong>${curEff.toFixed(1)}</strong> / 100</div>
    <small>100 × comfort_fraction / (|P_ac|/MAX_COOLING)</small>`;
  if (charts.chartAnEffTrend) {
    charts.chartAnEffTrend.data.labels = labels;
    charts.chartAnEffTrend.data.datasets[0].data = effScores;
    charts.chartAnEffTrend.update('none');
  }

  const { mae, rmse, errs } = computeModelErrors(hist);
  $('anModelMetrics').innerHTML = `
    <span>MAE <strong>${mae.toFixed(4)}</strong></span>
    <span>RMSE <strong>${rmse.toFixed(4)}</strong></span>
    <span>Live err <strong>${Math.abs(d.T_current - d.T_next_predicted).toFixed(4)}</strong></span>`;
  if (charts.chartAnModelScatter) {
    charts.chartAnModelScatter.data.datasets[0].data = hist.slice(-50).map(h => ({
      x: h.T_current, y: h.T_next_predicted,
    }));
    charts.chartAnModelScatter.update('none');
  }

  const rewards = hist.map(h => h.reward);
  $('anRlMetrics').innerHTML = `
    <span>Cum. reward <strong>${d.cumulative_reward.toFixed(2)}</strong></span>
    <span>Action entropy <strong>${(d.action_entropy ?? 0).toFixed(3)} bits</strong></span>
    <span>Exploration <strong>${((d.exploration_rate ?? 0) * 100).toFixed(1)}%</strong></span>
    <span>Reward var (20-step) <strong>${(d.reward_variance ?? 0).toFixed(4)}</strong></span>`;
  if (charts.chartAnRlReward) {
    charts.chartAnRlReward.data.labels = labels;
    charts.chartAnRlReward.data.datasets[0].data = rewards;
    charts.chartAnRlReward.data.datasets[1].data = movingAvg(rewards, 10);
    charts.chartAnRlReward.update('none');
  }

  const zt = d.zone_temps || [0, 0, 0, 0];
  const zc = d.zone_cooling || [0, 0, 0, 0];
  const ze = d.zone_comfort || zt.map(t => Math.max(0, 100 - Math.abs(t - (d.T_target || 0)) * 20));
  if (charts.chartAnZoneHeat) {
    charts.chartAnZoneHeat.data.datasets[0].data = zt;
    charts.chartAnZoneHeat.data.datasets[1].data = zc;
    charts.chartAnZoneHeat.data.datasets[2].data = ze;
    charts.chartAnZoneHeat.update('none');
  }

  const tempSpanC = zt.length ? (Math.max(...zt) - Math.min(...zt)) * (state.modelStats?.display_temp_scale ?? 5) : 0;
  $('anImpactKpis').innerHTML = `
    <div class="mini-kpi glass"><small>Temp span (zones)</small><div class="val">${tempSpanC.toFixed(2)}°C</div></div>
    <div class="mini-kpi glass"><small>Cooling power (P_ac)</small><div class="val">${Math.abs(d.P_ac).toFixed(2)}</div></div>
    <div class="mini-kpi glass"><small>Energy saved</small><div class="val">${energySavedFrom(d).toFixed(3)} kWh</div></div>
    <div class="mini-kpi glass"><small>CO₂ reduction</small><div class="val">${d.co2_saved.toFixed(2)} kg</div></div>`;
}

function updatePredictionsPage(d, forecast) {
  const rows = forecast?.predictions ?? [];
  if (!rows.length) return;

  const target = forecast.target_temp ?? d?.T_target ?? 0;
  const tMax = state.modelStats?.t_max ?? d?.t_max ?? target + 2.5;
  const currentStd = forecast.current_temp ?? d?.T_current ?? 0;
  const currentC = predToCelsius(currentStd);

  const tempsC = rows.map(r => predToCelsius(r.predicted_temp));
  const upperC = rows.map(r => predToCelsius(r.upper ?? r.predicted_temp + (state.modelStats?.prediction_band_std ?? 0.03)));
  const lowerC = rows.map(r => predToCelsius(r.lower ?? r.predicted_temp - (state.modelStats?.prediction_band_std ?? 0.03)));
  const labels = ['Now', ...rows.map(r => `+${r.step}`)];

  let over = 0, safe = 0, under = 0;
  rows.forEach(r => {
    const t = r.predicted_temp;
    if (t > tMax) over++;
    else if (t < target - 1.0) under++;
    else safe++;
  });
  const total = rows.length || 1;
  $('predRiskPanel').innerHTML = `
    <div class="risk-bar">Overheating <strong>${((over / total) * 100).toFixed(0)}%</strong>
      <div class="risk-track"><div style="width:${(over / total) * 100}%;height:100%;background:${C.red}"></div></div></div>
    <div class="risk-bar">Safe <strong>${((safe / total) * 100).toFixed(0)}%</strong>
      <div class="risk-track"><div style="width:${(safe / total) * 100}%;height:100%;background:${C.green}"></div></div></div>
    <div class="risk-bar">Overcooling <strong>${((under / total) * 100).toFixed(0)}%</strong>
      <div class="risk-track"><div style="width:${(under / total) * 100}%;height:100%;background:${C.blue}"></div></div></div>`;

  if (charts.chartPredRisk) {
    charts.chartPredRisk.data.datasets[0].data = [over, safe, under];
    charts.chartPredRisk.update('none');
  }

  const predStatus = (t) => {
    if (t >= tMax - 0.25) return { label: 'CRITICAL', cls: 'boost' };
    if (t > target + 0.3 || t < target - 0.5) return { label: 'WARM', cls: 'hold', style: `color:${C.amber}` };
    return { label: 'SAFE', cls: 'hold' };
  };
  const actionBadge = (action) => {
    const a = (action || 'hold').toLowerCase();
    if (a === 'boost') return { label: 'BOOST', cls: 'boost' };
    if (a === 'reduce') return { label: 'REDUCE', cls: 'reduce' };
    return { label: 'HOLD', cls: 'hold' };
  };

  $('predActionsPanel').innerHTML = `
    <table class="pred-table full">
      <tr><th>Step</th><th>Predicted Temp (°C)</th><th>Status</th><th>Recommended Action</th></tr>
      ${rows.map(r => {
        const st = predStatus(r.predicted_temp);
        const act = actionBadge(r.action);
        return `<tr>
          <td>+${r.step}</td>
          <td style="font-family:JetBrains Mono">${predToCelsius(r.predicted_temp).toFixed(1)}°C</td>
          <td><span class="badge ${st.cls}"${st.style ? ` style="${st.style}"` : ''}>${st.label}</span></td>
          <td><span class="badge ${act.cls}">${act.label}</span></td>
        </tr>`;
      }).join('')}
    </table>`;

  if (charts.chartPredForecast) {
    charts.chartPredForecast.data.labels = labels;
    charts.chartPredForecast.data.datasets[0].data = [null, ...tempsC];
    charts.chartPredForecast.data.datasets[1].data = [null, ...upperC];
    charts.chartPredForecast.data.datasets[2].data = [null, ...lowerC];
    charts.chartPredForecast.data.datasets[3].data = [currentC, ...rows.map(() => null)];
    charts.chartPredForecast.update('none');
  }
}

function buildZoneBars(containerId) {
  const el = $(containerId);
  if (!el || el.dataset.built) return;
  el.dataset.built = '1';
  el.innerHTML = ['Zone A', 'Zone B', 'Zone C', 'Zone D'].map((z, i) => `
    <div class="zone-bar"><label><span>${z}</span><span id="zc${containerId}_${i}">0%</span></label>
    <div class="bar-tr"><div class="bar-fi" id="zb${containerId}_${i}" style="width:0;background:${ZONE_HEX[i]};color:${ZONE_HEX[i]}"></div></div></div>`).join('');
}

function updateZoneBars(d, prefix) {
  (d.zone_cooling || []).forEach((v, i) => {
    const bar = $(`zb${prefix}_${i}`);
    const lbl = $(`zc${prefix}_${i}`);
    if (bar) bar.style.width = `${v}%`;
    if (lbl) lbl.textContent = `${Math.round(v)}%`;
  });
}

function buildModelAgentCards() {
  $('modelCard').innerHTML = `
    <h3 class="panel-h" style="margin-bottom:.5rem">Dynamics Model Performance (XGBoost)</h3>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;text-align:center;margin-bottom:.5rem">
      <div><div style="font-size:1.4rem;color:${C.green};font-family:JetBrains Mono">—</div><small>R² Score</small></div>
      <div><div style="font-size:1.4rem;color:${C.blue};font-family:JetBrains Mono">—</div><small>RMSE</small></div>
      <div><div style="font-size:1.4rem;color:${C.cyan};font-family:JetBrains Mono">—</div><small>Features</small></div>
    </div>
    <p style="font-size:.72rem;margin-bottom:.35rem">Live error: <span id="predErr" style="font-family:JetBrains Mono">—</span></p>
    <div style="height:100px"><canvas id="chartScatter"></canvas></div>
    <small style="color:#64748b;font-size:.62rem">Closer to diagonal = more accurate</small>`;
  mkChart('chartScatter', 'scatter', [
    { label: 'pts', data: [], backgroundColor: C.cyan, pointRadius: 4 },
    { label: 'ideal', data: [{ x: -2, y: -2 }, { x: 2, y: 2 }], type: 'line', borderColor: C.green, pointRadius: 0, borderDash: [4, 4] },
  ], {
    plugins: { legend: { display: false } },
    scales: {
      x: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,.05)' } },
      y: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,.05)' } },
    },
  });

  $('agentCard').innerHTML = `
    <h3 class="panel-h" style="margin-bottom:.5rem">PPO Agent Intelligence</h3>
    <div style="display:flex;gap:1rem;align-items:center">
      <svg width="100" height="60" viewBox="0 0 100 60"><path d="M10 50 A40 40 0 0 1 90 50" fill="none" stroke="#1e293b" stroke-width="8"/>
      <line id="gaugeNeedle" x1="50" y1="50" x2="50" y2="18" stroke="${C.cyan}" stroke-width="3" stroke-linecap="round" style="transform-origin:50px 50px"/></svg>
      <div><div style="font-size:.65rem;color:#94a3b8">Action</div><div id="actionVal" style="font-family:JetBrains Mono;font-size:1.2rem">0</div></div>
      <div><div style="font-size:.65rem;color:#94a3b8">Reward</div><div id="cumRewCard" style="font-family:JetBrains Mono;font-size:1.2rem;color:${C.green}">0</div></div>
    </div>
    <div style="margin:.5rem 0"><small>Episode</small><div class="prog"><span id="epBar" style="width:0%"></span></div></div>
    <div style="height:50px"><canvas id="chartAgentReward"></canvas></div>
    <div style="height:60px;margin-top:.35rem"><canvas id="chartAgentDist"></canvas></div>
    <p style="font-size:.72rem;margin-top:.35rem">Policy: <span id="policyMode">—</span> · <span id="agentBadge" class="badge hold">ACTIVE</span></p>`;
  mkChart('chartAgentReward', 'line', [{ data: [], borderColor: C.green, pointRadius: 0 }], { plugins: { legend: { display: false } } });
  mkChart('chartAgentDist', 'bar', [{
    data: [0, 0, 0],
    backgroundColor: [C.blue, C.green, C.amber],
  }], {
    plugins: { legend: { display: false } },
    scales: { x: { ticks: { color: '#94a3b8' } }, y: { ticks: { color: '#94a3b8' } } },
  });
  if (charts.chartAgentDist) {
    charts.chartAgentDist.data.labels = ['Reduce', 'Hold', 'Increase'];
  }
}

function buildZoneCards() {
  const grid = $('zoneCardsGrid');
  grid.innerHTML = ['A', 'B', 'C', 'D'].map((z, i) => `
    <div class="zone-card glass">
      <h3>Zone ${z}</h3>
      <div class="kpi-val" id="zoneTemp${i}" style="font-size:1.5rem">--°C</div>
      <label style="font-size:.72rem;margin:.5rem 0;display:block">Cooling override %<input type="range" id="zoneSlider${i}" min="0" max="100" value="50" style="width:100%"/></label>
      <p style="font-size:.72rem">Servers: 30 · Status: <span id="zoneStat${i}">OK</span></p>
      <div style="height:50px"><canvas id="zoneSpark${i}"></canvas></div>
    </div>`).join('');
  ['A', 'B', 'C', 'D'].forEach((_, i) => {
    mkChart(`zoneSpark${i}`, 'line', [{
      data: [], borderColor: ZONE_HEX[i], pointRadius: 0, tension: .3,
    }], { plugins: { legend: { display: false } }, scales: { x: { display: false }, y: { display: false } } });
  });
}

function buildRackDetail() {
  $('rackDetailPanel').innerHTML = ['A', 'B', 'C', 'D'].map((z, i) => `
    <div class="rack-row" style="padding:.5rem;border-bottom:1px solid rgba(255,255,255,.06);font-size:.75rem">
      <strong>Zone ${z}</strong>
      <div>Temp: <span id="rdTemp${i}">—</span></div>
      <div>Cooling: <span id="rdCool${i}">—</span>%</div>
      <div>Status: <span id="rdStat${i}" class="badge hold">OK</span></div>
      <div>Reward: <span id="rdRew${i}">—</span></div>
    </div>`).join('');
}

function renderPredTable(rows, tableId) {
  const tbl = $(tableId);
  if (!tbl) return;
  tbl.innerHTML = `<tr><th>Step</th><th>Temp</th><th>Trend</th><th>Action</th></tr>` +
    rows.map((r, i) => {
      const prev = i ? rows[i - 1].predicted_temp : state.last?.T_current;
      const arrow = r.predicted_temp > prev ? '▲' : r.predicted_temp < prev ? '▼' : '—';
      const act = r.action || r.recommended_action || 'hold';
      const col = act === 'boost' ? C.red : act === 'reduce' ? C.blue : C.green;
      return `<tr><td>+${r.step}s</td><td style="color:${col}">${r.predicted_temp_c ?? predToCelsius(r.predicted_temp).toFixed(1)}°C</td><td>${arrow}</td><td><span class="badge ${act}">${act}</span></td></tr>`;
    }).join('');
}

async function fetchPredictions() {
  try {
    return await post('/api/predict_forward', { steps: 6 });
  } catch {
    return { predictions: [], current_temp: 0, target_temp: 0 };
  }
}

function trackAction(a) {
  if (a < -0.3) state.episodeActions.reduce++;
  else if (a > 0.3) state.episodeActions.increase++;
  else state.episodeActions.hold++;
}

function applyPayload(d, opts = {}) {
  if (!d) return;
  const allowAutoShutdown = opts.allowAutoShutdown !== false;
  state.last = d;
  pushArr(state.history, d);

  const err = Math.abs(d.T_current - (d.T_target || 0));
  const predErr = Math.abs(d.T_current - d.T_next_predicted);

  flashEl($('kpiTemp'));
  $('kpiTemp').textContent = `${d.T_celsius}°C`;
  $('kpiTempSub').textContent = `Target ${(d.T_target_celsius ?? predToCelsius(d.T_target || 0)).toFixed(1)}°C · ε ${(err * (state.modelStats?.display_temp_scale ?? 5)).toFixed(2)}°C`;
  $('kpiEff').textContent = `${coolingEffFrom(d).toFixed(1)}%`;
  $('effBar').style.width = `${Math.min(100, coolingEffFrom(d))}%`;
  $('kpiCo2').textContent = `${d.co2_saved.toFixed(2)} kg`;
  $('co2Bar').style.width = `${Math.min(100, d.co2_saved * 8)}%`;

  $('stepReward').textContent = (d.reward >= 0 ? '+' : '') + d.reward.toFixed(2);
  $('stepReward').className = 'reward-badge ' + (d.reward >= 0 ? 'pos' : 'neg');
  $('agentDecision').textContent = d.agent_decision;
  buildZoneBars('zoneBarsOverview');
  updateZoneBars(d, 'zoneBarsOverview');

  const temps = d.zone_temps || [];
  const cTemps = zoneCelsius(temps);
  if (sceneOverview) sceneOverview.setTemps(temps, cTemps);
  if (sceneFull) sceneFull.setTemps(temps, cTemps);

  const labels = state.history.map((_, i) => i);
  setChartData(charts.chartTempOv, labels, [
    state.history.map(h => h.T_current),
    state.history.map(() => d.T_target),
  ]);
  trackAction(d.action);
  pushArr(state.actionHistory, d.action, 50);
  pushArr(state.rewardHistory, d.reward, 50);

  updateOverviewExtras(d);
  updateAnalyticsPage(d);
  trackEpisodeStep(d);
  updateEnergyPage(d);

  temps.forEach((t, i) => {
    const zt = $(`zoneTemp${i}`);
    if (zt) zt.textContent = `${cTemps[i].toFixed(1)}°C`;
    const sp = charts[`zoneSpark${i}`];
    if (sp) {
      pushArr(sp.data.datasets[0].data, t, 20);
      sp.data.labels = sp.data.datasets[0].data.map((_, j) => j);
      sp.update('none');
    }
    const rdT = $(`rdTemp${i}`), rdC = $(`rdCool${i}`);
    if (rdT) rdT.textContent = `${cTemps[i].toFixed(1)}°C`;
    if (rdC) rdC.textContent = Math.round((d.zone_cooling || [])[i] || 0);
    const rdR = $(`rdRew${i}`);
    if (rdR) rdR.textContent = d.cumulative_reward != null ? d.cumulative_reward.toFixed(2) : '—';
  });

  const pe = $('predErr');
  if (pe) {
    pe.textContent = predErr.toFixed(3);
    pe.style.color = predErr < 0.1 ? C.green : predErr < 0.3 ? C.amber : C.red;
  }
  pushArr(state.scatterPts, { x: d.T_current, y: d.T_next_predicted }, 20);
  if (charts.chartScatter) {
    charts.chartScatter.data.datasets[0].data = [...state.scatterPts];
    charts.chartScatter.update('none');
  }

  const needle = $('gaugeNeedle');
  if (needle) needle.setAttribute('transform', `rotate(${d.action * 80 - 40} 50 50)`);
  const av = $('actionVal');
  if (av) av.textContent = d.action.toFixed(2);
  const cr = $('cumRewCard');
  if (cr) { cr.textContent = d.cumulative_reward.toFixed(1); cr.style.color = d.cumulative_reward >= 0 ? C.green : C.red; }
  const ep = $('epBar');
  if (ep) ep.style.width = `${(d.step / 200) * 100}%`;
  if (charts.chartAgentReward) {
    setChartData(charts.chartAgentReward, state.rewardHistory.map((_, i) => i), [state.rewardHistory]);
  }
  const tot = state.episodeActions.reduce + state.episodeActions.hold + state.episodeActions.increase || 1;
  if (charts.chartAgentDist) {
    charts.chartAgentDist.data.datasets[0].data = [
      (state.episodeActions.reduce / tot) * 100,
      (state.episodeActions.hold / tot) * 100,
      (state.episodeActions.increase / tot) * 100,
    ];
    charts.chartAgentDist.update('none');
  }
  const pm = $('policyMode');
  if (pm) pm.textContent = policyLabel(d.system_state);

  setSystemUI(d.system_state);

  if (allowAutoShutdown && d.system_state === 'RUNNING' && (d.T_current - (d.T_target || 0)) > SHUTDOWN_STD) {
    post('/api/emergency_shutdown', { reason: 'Auto: temperature exceeded shutdown threshold' });
  }
}

function variance(arr) {
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  return arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length;
}

async function applyPredictions(resp) {
  const forecast = resp?.predictions
    ? resp
    : { predictions: Array.isArray(resp) ? resp : [], current_temp: state.last?.T_current, target_temp: state.last?.T_target };
  const rows = forecast.predictions;
  if (!rows?.length) return;
  state.forecastMeta = forecast;
  renderPredTable(rows, 'predTableOv');
  renderPredTable(rows, 'predTableFull');
  const temps = rows.map(r => predToCelsius(r.predicted_temp));
  if (charts.chartPredOv) {
    charts.chartPredOv.data.labels = rows.map(r => `+${r.step}s`);
    charts.chartPredOv.data.datasets[0].data = temps;
    charts.chartPredOv.update('none');
  }
  const ctx = state.last || { T_target: forecast.target_temp, t_max: state.modelStats?.t_max };
  updatePredictionsPage(ctx, forecast);
}

function queueRender(d) {
  state.pendingPayload = d;
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(async () => {
    state.renderQueued = false;
    const payload = state.pendingPayload;
    state.pendingPayload = null;
    if (payload) applyPayload(payload);
    const preds = await fetchPredictions();
    applyPredictions(preds);
  });
}

function setSystemUI(st) {
  const pill = $('statusPill');
  const dot = $('agentDot');
  const txt = $('agentStatusText');
  const badge = $('agentBadge');
  const pm = $('policyMode');
  const label = policyLabel(st);
  if (!pill) return;
  pill.className = 'status-pill';
  if (pm) pm.textContent = label;
  if (st === 'EMERGENCY') {
    pill.classList.add('emergency'); pill.textContent = 'EMERGENCY';
    dot.classList.remove('pulse'); txt.textContent = 'Emergency';
    if (badge) { badge.textContent = 'EMERGENCY'; badge.className = 'badge boost'; }
    sceneOverview?.setEmergency(true);
    sceneFull?.setEmergency(true);
  } else if (st === 'SAFE_MODE') {
    pill.classList.add('warn'); pill.textContent = 'SAFE MODE';
    dot.classList.add('pulse'); txt.textContent = 'Safe mode';
    $('safeBanner').classList.add('show');
    sceneOverview?.setSafeMode(true);
    sceneFull?.setSafeMode(true);
    sceneOverview?.setEmergency(false);
    sceneFull?.setEmergency(false);
    if (badge) { badge.textContent = 'SAFE MODE'; badge.className = 'badge hold'; }
  } else if (st === 'RUNNING') {
    pill.classList.add('optimal'); pill.textContent = 'ACTIVE';
    dot.classList.add('pulse'); txt.textContent = 'Active';
    $('safeBanner').classList.remove('show');
    sceneOverview?.setEmergency(false);
    sceneFull?.setEmergency(false);
    sceneOverview?.setSafeMode(false);
    sceneFull?.setSafeMode(false);
    if (badge) { badge.textContent = 'ACTIVE'; badge.className = 'badge hold'; }
  } else {
    pill.classList.add('optimal'); pill.textContent = 'STOPPED';
    dot.classList.remove('pulse'); txt.textContent = 'Stopped';
    if (badge) { badge.textContent = 'STOPPED'; badge.className = 'badge reduce'; }
  }
}

function addAlert(a) {
  state.alerts.unshift(a);
  if (state.alerts.length > 100) state.alerts.pop();
  if (!state.notifOpen) state.unread++;
  updateNotifUI();
  if (a.level === 'CRITICAL' || a.level === 'EMERGENCY') {
    $('bellWrap')?.classList.add('shake');
    setTimeout(() => $('bellWrap')?.classList.remove('shake'), 500);
  }
  const mini = $('alertsMini');
  if (mini) {
    const div = document.createElement('div');
    div.className = `alert-row ${a.level}`;
    div.textContent = a.title;
    mini.insertBefore(div, mini.firstChild);
    while (mini.children.length > 4) mini.removeChild(mini.lastChild);
  }
  renderAlertsFull();
}

function updateNotifUI() {
  $('bellBadge').textContent = state.unread;
  $('navBadge').textContent = state.alerts.length;
  const list = $('notifList');
  if (!list) return;
  list.innerHTML = state.alerts.slice(0, 8).map(a => `
    <div class="notif-item ${a.level}"><strong>${a.title}</strong><br><span style="color:#64748b;font-size:.65rem">${a.description || ''}</span></div>`).join('');
}

function renderAlertsFull() {
  const filter = $('alertFilter')?.value || '';
  const el = $('alertsFullList');
  if (!el) return;
  el.innerHTML = state.alerts
    .filter(a => !filter || a.level === filter)
    .map(a => `<div class="alert-row ${a.level}"><strong>${a.level}</strong> ${a.title}<br>${a.description || ''}<br><small>${a.timestamp || ''}</small></div>`)
    .join('');
}

function showEmergency(info) {
  document.body.classList.add('emergency-pulse');
  $('emergencyOverlay').classList.add('show');
  $('shutdownReason').textContent = info?.reason || 'Emergency shutdown';
  const tc = info?.temperature_c ?? (info?.temperature != null ? toCelsius(info.temperature) : null);
  $('shutdownDetails').textContent = `Time: ${info?.time || info?.timestamp || '—'} · Temp: ${tc != null ? tc.toFixed(1) : '—'}°C`;
  document.querySelectorAll('.kpi').forEach(k => k.style.borderColor = C.red);
  playAlarm();
  setSystemUI('EMERGENCY');
}

function hideEmergency() {
  document.body.classList.remove('emergency-pulse');
  $('emergencyOverlay').classList.remove('show');
  document.querySelectorAll('.kpi').forEach(k => k.style.borderColor = '');
  setSystemUI('RUNNING');
}

function playAlarm() {
  try {
    const ctx = new AudioContext();
    let t = 0;
    for (let i = 0; i < 5; i++) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 880;
      g.gain.value = 0.3;
      osc.connect(g); g.connect(ctx.destination);
      osc.start(t); osc.stop(t + 0.3);
      t += 0.5;
    }
  } catch (_) {}
}

async function loadModelStats() {
  const s = await get('/api/model_stats');
  state.modelStats = s;
  const modelCard = $('modelCard');
  if (modelCard && s) {
    const r2 = s.r2 != null ? s.r2.toFixed(3) : '—';
    const rmse = s.rmse != null ? s.rmse.toFixed(2) : '—';
    const feats = s.features != null ? s.features : '—';
    const h3 = modelCard.querySelector('.panel-h');
    modelCard.innerHTML = `
      ${h3 ? h3.outerHTML : '<h3 class="panel-h" style="margin-bottom:.5rem">Dynamics Model Performance (XGBoost)</h3>'}
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;text-align:center;margin-bottom:.5rem">
        <div><div id="modelR2Val" style="font-size:1.4rem;color:${C.green};font-family:JetBrains Mono">${r2}</div><small>R² Score</small></div>
        <div><div id="modelRmseVal" style="font-size:1.4rem;color:${C.blue};font-family:JetBrains Mono">${rmse}</div><small>RMSE</small></div>
        <div><div style="font-size:1.4rem;color:${C.cyan};font-family:JetBrains Mono">${feats}</div><small>Features</small></div>
      </div>
      <p style="font-size:.72rem;margin-bottom:.35rem">Live error: <span id="predErr" style="font-family:JetBrains Mono">—</span></p>
      <div style="height:100px"><canvas id="chartScatter"></canvas></div>
      <small style="color:#64748b;font-size:.62rem">Closer to diagonal = more accurate</small>`;
    mkChart('chartScatter', 'scatter', [
      { label: 'pts', data: [...state.scatterPts], backgroundColor: C.cyan, pointRadius: 4 },
      { label: 'ideal', data: [{ x: -2, y: -2 }, { x: 2, y: 2 }], type: 'line', borderColor: C.green, pointRadius: 0, borderDash: [4, 4] },
    ], {
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,.05)' } },
        y: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,.05)' } },
      },
    });
    if (state.last) {
      const pe = $('predErr');
      const predErr = Math.abs(state.last.T_current - state.last.T_next_predicted);
      if (pe) {
        pe.textContent = predErr.toFixed(3);
        pe.style.color = predErr < 0.1 ? C.green : predErr < 0.3 ? C.amber : C.red;
      }
    }
  }
  if (charts.chartFeatImp && s.feature_importance?.length) {
    charts.chartFeatImp.data.labels = s.feature_importance.map(f => f.feature);
    charts.chartFeatImp.data.datasets[0].data = s.feature_importance.map(f => f.importance);
    charts.chartFeatImp.update('none');
  }
}

async function syncHistory() {
  const hist = await get('/api/history');
  state.history = hist.slice(-MAX_HIST);
  if (!state.history.length) return;
  const last = state.history[state.history.length - 1];
  applyPayload(last, { allowAutoShutdown: false });
}

async function healthCheck() {
  try {
    const h = await get('/api/health');
    const stale = Date.now() / 1000 - h.last_step_time > 5;
    $('reconnectBanner').classList.toggle('show', stale && h.system_state === 'RUNNING');
    if (!stale) $('reconnectBanner').classList.remove('show');
  } catch {
    $('reconnectBanner').classList.add('show');
    socket?.connect();
  }
}

function initNav() {
  document.querySelectorAll('.nav-link').forEach(link => {
    link.addEventListener('click', e => {
      e.preventDefault();
      const view = link.dataset.view;
      document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));
      link.classList.add('active');
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      const target = $(`view-${view}`);
      if (target) target.classList.add('active');
      if (view === 'racks' && sceneFull) setTimeout(() => sceneFull.resize(), 100);
      if (view === 'analytics' || view === 'energy' || view === 'predictions') {
        Object.values(charts).forEach(c => c?.resize?.());
      }
    });
  });
}

function initUI() {
  buildOverviewExtras();
  buildZoneBars('zoneBarsOverview');
  buildModelAgentCards();
  buildZoneCards();
  buildRackDetail();
  $('co2MeterPanel').innerHTML = `<h3>CO₂ Savings</h3><div class="kpi-val" id="co2MeterVal" style="font-size:2rem;color:${C.cyan}">0 kg</div><div class="prog cyan"><span id="co2MeterBar"></span></div>`;

  $('bellBtn').onclick = () => {
    $('notifPanel').classList.toggle('open');
    state.notifOpen = $('notifPanel').classList.contains('open');
    if (state.notifOpen) { state.unread = 0; updateNotifUI(); }
  };
  $('markRead').onclick = () => { state.unread = 0; updateNotifUI(); };
  $('btnStart').onclick = async () => {
    try {
      const st = await get('/api/status');
      const r = await post(st.state === 'EMERGENCY' ? '/api/resume' : '/api/start');
      if (st.state === 'EMERGENCY') hideEmergency();
      setSystemUI(r.state || 'RUNNING');
      await syncHistory();
    } catch (e) { console.error('start', e); }
  };
  $('btnStop').onclick = () => post('/api/stop').then(r => {
    setSystemUI(r.state || 'STOPPED');
  }).catch(e => console.error('stop', e));
  $('btnSafe').onclick = () => post('/api/safe_mode').then(r => {
    setSystemUI(r.state || 'SAFE_MODE');
  }).catch(e => console.error('safe_mode', e));
  $('btnEmergency').onclick = () => post('/api/emergency_shutdown', {
    reason: 'Operator initiated emergency shutdown',
  }).then(info => {
    showEmergency(info);
    setSystemUI('EMERGENCY');
  }).catch(e => console.error('emergency', e));
  $('btnResumeOverlay').onclick = () => resumeSystem().catch(e => console.error('resume', e));
  $('btnClearAlerts').onclick = () => post('/api/clear_alerts').then(() => { state.alerts = []; renderAlertsFull(); updateNotifUI(); });
  $('btnExportAlerts').onclick = () => {
    const csv = 'level,title,description,timestamp\n' + state.alerts.map(a =>
      `"${a.level}","${a.title}","${(a.description || '').replace(/"/g, '""')}","${a.timestamp || ''}"`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'alerts.csv'; a.click();
  };
  $('alertFilter')?.addEventListener('change', renderAlertsFull);
  $('btnSaveSettings').onclick = () => post('/api/settings', {
    sim_interval: parseFloat($('setInterval').value),
    target_temp: parseFloat($('setTarget').value),
    warn_threshold: parseFloat($('setWarn').value),
    email_enabled: $('setEmailOn').checked,
    email_to: $('setEmail').value,
  });
  $('setInterval').oninput = e => { $('setIntervalVal').textContent = e.target.value; };
}

let socket = null;

function initSocket() {
  if (!ioConnect) {
    console.error('Socket.IO not loaded');
    return;
  }
  socket = ioConnect(window.location.origin, { transports: ['polling', 'websocket'] });
  socket.on('step_update', d => queueRender(d));
  socket.on('alert', a => addAlert(a));
  socket.on('shutdown_triggered', showEmergency);
  socket.on('safe_mode_activated', () => setSystemUI('SAFE_MODE'));
  socket.on('system_resumed', () => {
    hideEmergency();
    setSystemUI('RUNNING');
  });
  socket.on('connect', async () => {
    $('reconnectBanner')?.classList.remove('show');
    try {
      const st = await syncServerState();
      if (st.state === 'STOPPED') {
        await post('/api/start');
        setSystemUI('RUNNING');
      }
      await syncHistory();
      const preds = await fetchPredictions();
      applyPredictions(preds);
    } catch (e) {
      console.error('socket connect sync', e);
    }
  });
  socket.on('disconnect', () => $('reconnectBanner')?.classList.add('show'));
}

async function boot() {
  if (!ChartLib) console.error('Chart.js not loaded — check script tag order');
  if (!ioConnect) console.error('Socket.IO not loaded');

  try { initNav(); } catch (e) { console.error('initNav', e); }
  try { initUI(); } catch (e) { console.error('initUI', e); }
  try { initCharts(); } catch (e) { console.error('initCharts', e); }
  try { initAnalyticsCharts(); } catch (e) { console.error('initAnalyticsCharts', e); }
  try { initPredictionsCharts(); } catch (e) { console.error('initPredictionsCharts', e); }

  try {
    const elOv = $('rack3dOverview');
    if (elOv) sceneOverview = new DataCenterScene(elOv, { height: 320 });
  } catch (e) { console.error('sceneOverview', e); }

  try {
    const elFull = $('rack3dFull');
    if (elFull) sceneFull = new DataCenterScene(elFull, { height: 500, fullscreen: true });
  } catch (e) { console.error('sceneFull', e); }

  try { initSocket(); } catch (e) { console.error('initSocket', e); }

  try { await loadModelStats(); } catch (e) { console.error('loadModelStats', e); }

  try {
    const alerts = await get('/api/alerts');
    (alerts || []).forEach(a => addAlert(a));
  } catch (e) { console.error('alerts', e); }

  setInterval(() => {
    const c = $('clock');
    if (c) c.textContent = new Date().toTimeString().slice(0, 8);
  }, 1000);
  setInterval(healthCheck, 5000);
  healthCheck();

  try {
    const st = await ensureSimulationRunning();
    if (st.state === 'RUNNING' || st.state === 'SAFE_MODE') await syncHistory();
    else if (st.shutdown) showEmergency(st.shutdown);
    await syncEpisodeHistory();
    const preds = await fetchPredictions();
    applyPredictions(preds);
  } catch (e) { console.error('status/start', e); }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => boot().catch(console.error));
} else {
  boot().catch(console.error);
}
