'use strict';
// Tiszta (mellékhatás nélküli) szabályozó logika – unit-tesztelhető.

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) throw new Error(`Hibás időpont: ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

// schedule: [{start:"06:30", target:23, night?:bool}, ...] (bármilyen sorrendben)
// Visszaadja az aktuális szakaszt + egy kulcsot (dátum + kezdés), ami szakaszváltáskor változik.
function currentPeriod(schedule, date) {
  const list = schedule
    .map((p, i) => ({ ...p, idx: i, min: parseHHMM(p.start) }))
    .sort((a, b) => a.min - b.min);
  const nowMin = date.getHours() * 60 + date.getMinutes();
  let cur = null;
  for (const p of list) if (p.min <= nowMin) cur = p;
  let dayOffset = 0;
  if (!cur) { cur = list[list.length - 1]; dayOffset = -1; } // éjfél után: előző napi utolsó szakasz
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayOffset);
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}@${cur.start}`;
  return { period: cur, key, list };
}

// Az éjszakai szakaszt megelőző nappali cél (fagyvédelemhez).
function previousDayTarget(list, period) {
  const i = list.findIndex(p => p.idx === period.idx);
  for (let k = 1; k <= list.length; k++) {
    const p = list[(i - k + list.length) % list.length];
    if (!p.night) return p.target;
  }
  return period.target;
}

const round05 = v => Math.round(v * 2) / 2;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Alapcél a menetrend + fagyvédelem alapján.
function baseTarget(schedule, date, outdoorTemp, opts) {
  const { period, key, list } = currentPeriod(schedule, date);
  let target = period.target;
  let frost = false;
  if (period.night && typeof outdoorTemp === 'number' && outdoorTemp < opts.frostLimit) {
    const dayT = previousDayTarget(list, period);
    const t = dayT - opts.frostNightDrop;
    if (t > target) { target = t; frost = true; }
  }
  return { target, frost, period, key };
}

/**
 * Döntés egy szobára.
 * in: { roomTarget, roomTemp (null ha nincs friss), bias, night, opts }
 * out: { setpoint, fan, error }
 */
function decide(inp) {
  const o = inp.opts;
  let error = null;
  let sp;
  if (typeof inp.roomTemp === 'number') {
    error = inp.roomTarget - inp.roomTemp;
    sp = inp.roomTarget + inp.bias + o.kp * error;
  } else {
    sp = inp.roomTarget + inp.bias; // szenzor nélkül: csak tanult eltolás
  }
  sp = clamp(sp, o.minSetpoint, Math.min(o.maxSetpoint, inp.roomTarget + o.maxAboveTarget));
  sp = round05(sp);

  let fan;
  // hiszterézis: ha már magas fokozaton van, csak akkor vesz vissza, ha az eltérés jóval a határ alá csökkent
  const hiOn = o.fanHighError, hiOff = o.fanHighError - o.fanHysteresis;
  if (error === null) fan = o.fanNear;
  else if (error > hiOn || (inp.prevFan === o.fanHigh && error > hiOff)) fan = o.fanHigh;
  else if (error > o.fanMidError) fan = o.fanMid;
  // túl meleg a szoba: a fok helyett a ventilátort vesszük vissza (hiszterézissel: csak a célhoz visszaérve áll vissza)
  else if (error < -o.fanLowError || (inp.prevFan === o.fanLow && error < -o.fanLowError + o.fanHysteresis)) fan = o.fanLow;
  else fan = o.fanNear;
  if (inp.night) fan = Math.min(fan, o.fanNightMax);
  return { setpoint: sp, fan, error };
}

// Szűrt szobahő: a legutóbbi windowMin perc (és legalább az előző mérés) legnagyobb értéke.
// Így egy rövid esés nem számít, egy emelkedés viszont azonnal látszik.
function filteredTemp(hist, current, now, windowMin) {
  if (typeof current !== 'number') return null;
  const h = Array.isArray(hist) ? hist.filter(x => x && typeof x.v === 'number') : [];
  let m = current;
  h.forEach((x, i) => {
    const recent = now - x.t <= windowMin * 60000;
    const prevOne = i === h.length - 2; // az utolsó előtti mérés mindig számít (ritkán küldő szenzor)
    if (recent || prevOne) m = Math.max(m, x.v);
  });
  return m;
}

// Tanult eltolás frissítése (hívd ~30 percenként).
function updateBias(bias, error, opts) {
  if (error === null || Math.abs(error) <= opts.biasDeadband) return bias;
  const nb = bias + Math.sign(error) * opts.biasStep;
  return Math.round(clamp(nb, opts.biasMin, opts.biasMax) * 100) / 100;
}

const DEFAULTS = {
  kp: 0.7,
  // 19,5 alá nem állítjuk: alacsonyabb értéknél a klíma kompresszora leáll, de a ventilátor tovább fúj → hideg huzat
  minSetpoint: 19.5,
  maxSetpoint: 30,
  maxAboveTarget: 6,
  fanHigh: 80, fanMid: 70, fanNear: 70, fanNightMax: 40,
  fanHighError: 1.0, fanMidError: 0.3,
  fanLow: 30, fanLowError: 0.5,   // ha a szoba ennyivel a cél fölött van, a ventilátor fanLow-ra lassul
  biasStep: 0.1, biasDeadband: 0.3, biasMin: -1, biasMax: 3.5,
  biasIntervalMin: 30,
  // Fagy-mód: ha kint frostLimit alatt van, nincs éjszakai csökkentés, nincs Sleep, és éjjel sincs ventilátor-korlát
  frostLimit: -2, frostNightDrop: 0,
  minCommandIntervalMin: 30,
  minDownIntervalMin: 5,   // visszavétel (le a fok / lassabb ventilátor) ennyi percenként is mehet
  dropFilterMin: 10,       // szobahő-esésre csak ennyi perc után reagál
  setpointDeadband: 1.0,   // csak ennyi eltérésnél küld új fokot (szenzorzaj ellen)
  fanHysteresis: 0.5,
  buttonStep: 1.0, offsetMax: 3,
  buttonBiasStep: 0.5,     // gombnyomásra a tanult eltolás is ennyit változik (a visszajelzésből tanul)
  staleMin: 40,
  lowBattery: 15,
};

module.exports = { parseHHMM, currentPeriod, baseTarget, decide, updateBias, filteredTemp, round05, clamp, DEFAULTS };
