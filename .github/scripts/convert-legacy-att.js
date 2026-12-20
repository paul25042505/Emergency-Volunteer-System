// 一次性：把舊版（Google Sheets 匯入）中文欄位的打卡紀錄轉成新格式
//   日期→date（UTC→台北 YYYY-MM-DD）、姓名→memberName、簽到/簽退時間→checkinTime/checkoutTime（台北 HH:MM）
//   協勤時數→hours、類別→dutyType、職稱→title、出勤次數→count、服務人次→service
//   簽到簽名/簽退簽名 → attSigs/{id}.checkinSig/checkoutSig，主文件 hasSig
// 中文欄位會移除（簽名搬到 attSigs 後主文件不再存大圖）；原始資料完整備份在 legacyAttBackup/{id}
// DRY_RUN=true（預設）只列出轉換前後對照，不寫入。
// DEDUP=true 時刪除（皆先備份）：
//   1. 完全相同的重複紀錄（只保留一筆）
//   2. 已有相同姓名、日期、簽到時間的新格式紀錄（避免時數重複計算）
//   3. 姓名欄是一串 ID、名單查無此人的紀錄
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

initializeApp({ projectId: 'rescue-volunteer-a33f1' });
const db = getFirestore();
const DRY = process.env.DRY_RUN !== 'false';
const DEDUP = process.env.DEDUP === 'true';

const TPE = 8 * 3600 * 1000;
const pad = n => String(n).padStart(2, '0');
const toTpe = v => {
  if (v === null || v === undefined || v === '') return null;
  const d = (typeof v.toDate === 'function') ? v.toDate() : new Date(v);
  return isNaN(d) ? null : new Date(d.getTime() + TPE);
};
const toDate = v => { const t = toTpe(v); return t ? `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}` : ''; };
const toHM = v => { const t = toTpe(v); return t ? `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}` : ''; };
const num = (v, f) => { const n = f(v); return isNaN(n) ? 0 : n; };
const sigLen = s => (typeof s === 'string' && s.startsWith('data:')) ? s.length : 0;
const hash = s => { let h = 0; for (let i = 0; i < (s || '').length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(16); };

(async () => {
  const snap = await db.collection('attendance').get();
  const legacy = snap.docs.filter(d => { const x = d.data(); return !x.date && !x.memberName && ('日期' in x || '姓名' in x); });
  console.log(`attendance 共 ${snap.size} 筆，舊格式 ${legacy.length} 筆`);

  // 名單：whitelist / members 的 name → unit/title；姓名欄若是文件 ID，嘗試反查
  const people = {}; const byId = {};
  for (const col of ['whitelist', 'members']) {
    const s = await db.collection(col).get();
    s.docs.forEach(d => { const x = d.data(); const nm = x.memberName || x.name; if (nm) { byId[d.id] = { col, name: nm }; if (!people[nm]) people[nm] = x; } });
  }

  const rows = [];
  for (const d of legacy) {
    const x = d.data();
    let name = (x['姓名'] || '').toString().trim();
    let nameNote = '';
    if (/^[A-Za-z0-9]{20}$/.test(name)) {
      const hit = byId[name];
      if (hit) { nameNote = `姓名欄是 ${hit.col}/${name} 的文件 ID → ${hit.name}`; name = hit.name; }
      else {
        // 再找其他集合是否有這個 ID
        const found = [];
        for (const col of ['attendance', 'outingRecords', 'dutySchedule', 'items', 'confirmTasks', 'meetingEvents', 'attSigs']) {
          const g = await db.collection(col).doc(name).get();
          if (g.exists) { const y = g.data(); found.push(`${col}(${y.memberName || y.name || y.date || ''})`); }
        }
        nameNote = `⚠ 姓名欄是一串 ID，名單中查無此人${found.length ? '；在 ' + found.join('、') + ' 找到同 ID 文件' : '；其他集合也查無'}`;
      }
    }
    const p = people[name] || {};
    const out = {
      date: toDate(x['日期']),
      memberName: name,
      unit: p.unit || '',
      title: x['職稱'] || p.title || '',
      dutyType: x['類別'] || '協勤',
      checkinTime: toHM(x['簽到時間']),
      checkoutTime: toHM(x['簽退時間']),
      hours: num(x['協勤時數'], parseFloat),
      count: num(x['出勤次數'], v => parseInt(v)),
      service: num(x['服務人次'], v => parseInt(v)),
      hasSig: !!(sigLen(x['簽到簽名']) || sigLen(x['簽退簽名'])),
    };
    const key = [out.memberName, out.date, out.checkinTime, out.checkoutTime, out.hours, out.count, out.service, hash(x['簽到簽名']), hash(x['簽退簽名'])].join('|');
    rows.push({ d, x, out, key, nameNote });
  }

  rows.sort((a, b) => a.out.date.localeCompare(b.out.date) || a.out.memberName.localeCompare(b.out.memberName) || a.d.id.localeCompare(b.d.id));
  const groups = {};
  rows.forEach(r => (groups[r.key] = groups[r.key] || []).push(r));
  rows.forEach(r => { const g = groups[r.key]; r.dupOf = g[0] === r ? null : g[0].d.id; r.dupCount = g.length; });
  // 已存在的新格式紀錄（同姓名、同日期、同簽到時間）
  const modern = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.date && x.memberName);
  rows.forEach(r => {
    const m = modern.find(x => x.memberName === r.out.memberName && x.date === r.out.date && (x.checkinTime || '') === r.out.checkinTime);
    if (m) r.existing = `#${m.attNo ?? '-'} ${m.checkinTime || ''}-${m.checkoutTime || ''} ${m.hours ?? 0}h（${m.id}）`;
    r.badName = /^[A-Za-z0-9]{20}$/.test(r.out.memberName);
    r.drop = r.dupOf ? '重複' : r.existing ? '已有新格式紀錄' : r.badName ? '姓名是 ID、查無此人' : '';
  });

  console.log('\n── 轉換前後對照（簽名只顯示有無）──');
  rows.forEach(r => {
    const x = r.x, o = r.out;
    console.log(`\n${r.d.id}  (原序號 #${x.attNo ?? '-'})${r.dupOf ? `  【重複，與 ${r.dupOf} 完全相同】` : r.dupCount > 1 ? `  【此組共 ${r.dupCount} 筆相同】` : ''}`);
    const sh = v => (v && typeof v.toDate === 'function') ? v.toDate().toISOString() : v;
    console.log(`  前：日期=${sh(x['日期'])} 姓名=${x['姓名']} 職稱=${x['職稱']} 類別=${x['類別']} 簽到=${sh(x['簽到時間'])} 簽退=${sh(x['簽退時間'])} 時數=${x['協勤時數']} 出勤次數=${x['出勤次數']} 服務人次=${x['服務人次']} 簽到簽名=${sigLen(x['簽到簽名']) ? '有' : '無'} 簽退簽名=${sigLen(x['簽退簽名']) ? '有' : '無'}`);
    console.log(`  後：date=${o.date} memberName=${o.memberName} unit=${o.unit || '(空)'} title=${o.title || '(空)'} dutyType=${o.dutyType} checkin=${o.checkinTime || '(空)'} checkout=${o.checkoutTime || '(空)'} hours=${o.hours} count=${o.count} service=${o.service} hasSig=${o.hasSig}`);
    if (r.nameNote) console.log(`  ${r.nameNote}`);
    if (r.existing) console.log(`  ⚠ 已有新格式紀錄 ${r.existing}`);
    console.log(`  → ${DEDUP && r.drop ? '刪除（' + r.drop + '）' : '轉換'}`);
    if (!people[o.memberName]) console.log(`  ⚠ 「${o.memberName}」不在目前名單（whitelist/members）`);
    if (o.checkinTime && o.checkoutTime && o.checkoutTime < o.checkinTime) console.log('  ⚠ 簽退時間早於簽到時間');
  });
  const dups = rows.filter(r => r.drop);
  console.log(`\n── 摘要：舊格式 ${rows.length} 筆，相同內容分成 ${Object.keys(groups).length} 組，重複多餘 ${dups.length} 筆 ──`);
  console.log(DEDUP ? `DEDUP=true：將刪除 ${dups.length} 筆（重複 ${rows.filter(r => r.dupOf).length}、已有新格式 ${rows.filter(r => !r.dupOf && r.existing).length}、姓名是 ID ${rows.filter(r => !r.dupOf && !r.existing && r.badName).length}），轉換 ${rows.length - dups.length} 筆` : `DEDUP=false：${rows.length} 筆全部轉換，不刪除`);
  rows.filter(r => !DEDUP || !r.drop).forEach(r => console.log(`  轉換：${r.d.id} ${r.out.date} ${r.out.memberName} ${r.out.unit || '(無分隊)'} ${r.out.checkinTime || '--'}-${r.out.checkoutTime || '--'} ${r.out.hours}h 人次${r.out.service}`));
  if (DRY) { console.log('DRY_RUN：不寫入'); return; }

  let conv = 0, del = 0;
  for (const r of rows) {
    const x = r.x;
    await db.collection('legacyAttBackup').doc(r.d.id).set({ ...x, _backupAt: FieldValue.serverTimestamp() });
    if (DEDUP && r.drop) {
      await r.d.ref.delete(); await db.collection('attSigs').doc(r.d.id).delete(); del++; continue;
    }
    const batch = db.batch();
    const upd = { ...r.out, _u: FieldValue.serverTimestamp(), legacyImport: true };
    ['日期', '姓名', '簽到時間', '簽退時間', '協勤時數', '類別', '職稱', '簽到簽名', '簽退簽名', '出勤次數', '服務人次']
      .forEach(k => { if (k in x) upd[k] = FieldValue.delete(); });
    batch.update(r.d.ref, upd);
    if (r.out.hasSig) {
      const sig = {};
      if (sigLen(x['簽到簽名'])) sig.checkinSig = x['簽到簽名'];
      if (sigLen(x['簽退簽名'])) sig.checkoutSig = x['簽退簽名'];
      batch.set(db.collection('attSigs').doc(r.d.id), sig, { merge: true });
    }
    await batch.commit(); conv++;
  }
  if (del) await db.collection('settings').doc('syncState').set({ attendance_delVer: FieldValue.increment(1) }, { merge: true });
  console.log(`完成：轉換 ${conv} 筆，刪除重複 ${del} 筆（原始資料備份於 legacyAttBackup）`);
})().catch(e => { console.error(e); process.exit(1); });
