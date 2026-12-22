// 一次性：依備勤時間重算打卡紀錄的出勤次數與服務人次（與系統「資料修復」相同邏輯：空跑算次數不算人次、案件未填服務人次時保留原值）
// DRY_RUN=true（預設）只列出差異，不寫入。
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
initializeApp({ projectId: 'rescue-volunteer-a33f1' });
const db = getFirestore();
const DRY = process.env.DRY_RUN !== 'false';

// 系統內查無對應案件、應保留原值的紀錄（2026-12-20 前已被誤改為 0，這裡還原）
const RESTORE = {
  lWforDAt3pX47ZKsnli6: { label: '2026-03-14 林弘科 08:00-13:00', count: 2, service: 1 },
  '8N5cF7bSftO7LcqNIbIn': { label: '2026-03-25 劉宛昀 17:30-19:00', count: 1, service: 1 },
  DZ8SLb9IsBGXfiyukMjp: { label: '2026-04-14 張靜如（舊格式轉入，無簽到時間）', count: 0, service: 2 },
};

const isSkip = o => (typeof o.services === 'string' ? o.services.split('、') : (o.services || [])).includes('空跑');
const blank = v => v === undefined || v === null || v === '';
function calc(a, outs) {
  const cin = a.checkinTime || '', cout = a.checkoutTime || '';
  const valid = outs.filter(o => {
    const t = o.timeOut || '';
    if (!cin || !t) return true;
    return cout ? (t >= cin && t <= cout) : t >= cin;
  });
  // 空跑算出勤次數、服務人次為 0；案件類別不影響
  const unknown = valid.some(o => !isSkip(o) && blank(o.serviceCount));
  const sum = valid.reduce((s, o) => s + (isSkip(o) ? 0 : (parseInt(o.serviceCount) || 0)), 0);
  return { count: valid.length, service: (unknown && !blank(a.service)) ? (Number(a.service) || 0) : sum };
}

(async () => {
  const [aSnap, oSnap] = await Promise.all([db.collection('attendance').get(), db.collection('outingRecords').get()]);
  const om = {};
  oSnap.docs.forEach(d => { const o = d.data(); const k = (o.memberName || '') + '|' + (o.date || ''); (om[k] = om[k] || []).push(o); });
  const diffs = [];
  aSnap.docs.forEach(d => {
    const a = d.data();
    if (!a.date) return;
    const cur = { count: a.count || 0, service: a.service || 0 };
    const nw = RESTORE[d.id] ? { count: RESTORE[d.id].count, service: RESTORE[d.id].service } : calc(a, om[(a.memberName || '') + '|' + a.date] || []);
    if (cur.count !== nw.count || cur.service !== nw.service) diffs.push({ ref: d.ref, a, cur, nw, restore: !!RESTORE[d.id] });
  });
  diffs.sort((x, y) => x.a.date.localeCompare(y.a.date));
  console.log(`打卡 ${aSnap.size} 筆、案件 ${oSnap.size} 筆；需更新 ${diffs.length} 筆`);
  diffs.forEach(x => console.log(`  ${x.a.date} ${x.a.memberName} ${x.a.checkinTime || '??'}-${x.a.checkoutTime || '??'}  次數 ${x.cur.count}→${x.nw.count}  人次 ${x.cur.service}→${x.nw.service}${x.restore ? '  （還原原值）' : ''}`));
  if (DRY) { console.log('DRY_RUN：不寫入'); return; }
  for (let i = 0; i < diffs.length; i += 400) {
    const b = db.batch();
    diffs.slice(i, i + 400).forEach(x => b.update(x.ref, { count: x.nw.count, service: x.nw.service, _u: FieldValue.serverTimestamp() }));
    await b.commit();
  }
  console.log(`完成：已更新 ${diffs.length} 筆`);
})().catch(e => { console.error(e); process.exit(1); });
