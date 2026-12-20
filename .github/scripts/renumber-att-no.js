// 一次性：刪除空白打卡紀錄（無日期、無姓名、無簽到時間），並將其餘紀錄依 日期 → 簽到時間 → 建立時間 重新編號為 1..N
// DRY_RUN=true 時只列出將刪除的紀錄與編號預覽，不寫入。
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

initializeApp({ projectId: 'rescue-volunteer-a33f1' });
const db = getFirestore();
const DRY = process.env.DRY_RUN !== 'false';

(async () => {
  const counterRef = db.collection('settings').doc('attNoCounter');
  const startCounter = ((await counterRef.get()).data() || {}).value || 0;

  const snap = await db.collection('attendance').get();
  const docs = snap.docs.map(d => ({ ref: d.ref, id: d.id, data: d.data() }));
  // 注意：舊版（Google Sheets 匯入）紀錄使用中文欄位（日期、姓名、簽到時間…），不可視為空白
  const LEGACY_KEYS = ['日期','姓名','簽到時間','簽退時間','協勤時數','類別'];
  const isEmpty = d => !d.data.date && !d.data.memberName && !d.data.checkinTime
    && !LEGACY_KEYS.some(k => d.data[k] !== undefined && d.data[k] !== null && d.data[k] !== '');
  const empties = docs.filter(isEmpty);
  const keep = docs.filter(d => !isEmpty(d));
  const ms = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : 0;
  keep.sort((a, b) =>
    (a.data.date || '').localeCompare(b.data.date || '') ||
    (a.data.checkinTime || '').localeCompare(b.data.checkinTime || '') ||
    (ms(a.data._t) - ms(b.data._t)) ||
    a.id.localeCompare(b.id));

  console.log(`總筆數 ${docs.length}，空白紀錄 ${empties.length}，保留 ${keep.length}，目前計數器 ${startCounter}`);
  console.log('── 將刪除的空白紀錄（欄位內容）──');
  empties.forEach(d => {
    const f = Object.fromEntries(Object.entries(d.data).map(([k, v]) => [k, (v && typeof v.toDate === 'function') ? v.toDate().toISOString() : v]));
    console.log(' ', d.id, JSON.stringify(f));
  });
  const changes = keep.map((d, i) => ({ d, no: i + 1 })).filter(x => x.d.data.attNo !== x.no);
  console.log(`── 重新編號：${keep.length} 筆，其中 ${changes.length} 筆序號會改變 ──`);
  keep.slice(0, 3).forEach((d, i) => console.log(`  #${i + 1}`, d.data.date, d.data.checkinTime, d.data.memberName, `(原 #${d.data.attNo})`));
  keep.slice(-2).forEach((d, i) => console.log(`  #${keep.length - 1 + i}`, d.data.date, d.data.checkinTime, d.data.memberName, `(原 #${d.data.attNo})`));
  if (DRY) { console.log('DRY_RUN：不寫入'); return; }

  // 刪除空白紀錄（含簽名子文件）
  for (let i = 0; i < empties.length; i += 200) {
    const batch = db.batch();
    empties.slice(i, i + 200).forEach(d => { batch.delete(d.ref); batch.delete(db.collection('attSigs').doc(d.id)); });
    await batch.commit();
  }
  console.log(`已刪除 ${empties.length} 筆空白紀錄`);
  // 重新編號（寫入 _u 讓各裝置增量同步取得新序號）
  for (let i = 0; i < changes.length; i += 400) {
    const batch = db.batch();
    changes.slice(i, i + 400).forEach(x => batch.update(x.d.ref, { attNo: x.no, _u: FieldValue.serverTimestamp() }));
    await batch.commit();
    console.log(`已更新序號 ${Math.min(i + 400, changes.length)} / ${changes.length}`);
  }
  // 計數器接到最後一號；若執行期間有人新打卡（計數器被動過），請重跑一次即可修正
  const N = keep.length;
  await db.runTransaction(async tx => {
    const cur = ((await tx.get(counterRef)).data() || {}).value || 0;
    if (cur !== startCounter) throw new Error(`執行期間有新打卡（計數器 ${startCounter} → ${cur}），請再執行一次本工作`);
    tx.set(counterRef, { value: N }, { merge: true });
  });
  // 通知各裝置：有刪除，下次同步整份重抓
  if (empties.length) await db.collection('settings').doc('syncState').set({ attendance_delVer: FieldValue.increment(1) }, { merge: true });
  console.log('完成，計數器 =', N, '，下一筆新打卡為 #' + (N + 1));
})().catch(e => { console.error(e); process.exit(1); });
