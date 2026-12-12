// 一次性：替既有簽到退紀錄補上流水號 attNo（依 日期 → 簽到時間 → 建立時間 排序）
// 並把 settings/attNoCounter 設為目前最大號，之後新紀錄由前端接續編號。
// 已有 attNo 的紀錄不會變動；可重複執行（只補沒有編號的）。
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

initializeApp({ projectId: 'rescue-volunteer-a33f1' });
const db = getFirestore();
const DRY = process.env.DRY_RUN === 'true';

(async () => {
  const snap = await db.collection('attendance').get();
  const docs = snap.docs.map(d => ({ ref: d.ref, id: d.id, ...d.data() }));
  const ms = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : 0;
  let maxNo = 0;
  docs.forEach(d => { if (Number.isInteger(d.attNo)) maxNo = Math.max(maxNo, d.attNo); });

  const todo = docs.filter(d => !Number.isInteger(d.attNo)).sort((a, b) =>
    (a.date || '').localeCompare(b.date || '') ||
    (a.checkinTime || '').localeCompare(b.checkinTime || '') ||
    (ms(a._t) - ms(b._t)) ||
    a.id.localeCompare(b.id));

  console.log(`總筆數 ${docs.length}，已有編號 ${docs.length - todo.length}（最大 ${maxNo}），待補 ${todo.length}`);
  if (maxNo > 0 && todo.length) console.log('注意：已有部分紀錄有編號，待補的會從', maxNo + 1, '開始接續');

  let n = maxNo;
  const assignments = todo.map(d => ({ ref: d.ref, attNo: ++n, date: d.date, name: d.memberName }));
  assignments.slice(0, 3).forEach(a => console.log('  例：', a.attNo, a.date, a.name));
  if (DRY) { console.log('DRY_RUN：不寫入'); return; }

  for (let i = 0; i < assignments.length; i += 400) {
    const batch = db.batch();
    assignments.slice(i, i + 400).forEach(a => batch.update(a.ref, { attNo: a.attNo, _u: FieldValue.serverTimestamp() }));
    await batch.commit();
    console.log(`已寫入 ${Math.min(i + 400, assignments.length)} / ${assignments.length}`);
  }
  // 計數器只往上調，不往下（避免與期間內新增的紀錄撞號）
  await db.runTransaction(async tx => {
    const ref = db.collection('settings').doc('attNoCounter');
    const cur = await tx.get(ref);
    const v = cur.exists ? (cur.data().value || 0) : 0;
    tx.set(ref, { value: Math.max(v, n) }, { merge: true });
  });
  console.log('完成，計數器 =', n);
})().catch(e => { console.error(e); process.exit(1); });
