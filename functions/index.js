const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onRequest }         = require('firebase-functions/v2/https');
const { onSchedule }        = require('firebase-functions/v2/scheduler');
const { initializeApp }     = require('firebase-admin/app');
const { getFirestore }      = require('firebase-admin/firestore');
const { getMessaging }      = require('firebase-admin/messaging');

initializeApp();

const REGION = 'asia-east1';
const TZ     = 'Asia/Taipei';

const SITE_URL = 'https://paul25042505.github.io/Emergency-Volunteer-System/';
const ICON_URL = 'https://paul25042505.github.io/Emergency-Volunteer-System/icon-192.png';

// ══════════════════════════════════════════════════════════════════════
// ── 推播共用常數 / 工具函式 ──────────────────────────────────────────
//    ⚠️ PUSH_TYPES 與 index.html 內同名常數需手動保持同步（前後端無共享模組機制）
// ══════════════════════════════════════════════════════════════════════

const PUSH_TYPES = {
  ANNOUNCEMENT: 'announcement', // 公告
  CORRECTION:   'correction',   // 修正申請
  FEEDBACK:     'feedback',     // 意見回饋
  SCHEDULE:     'schedule',     // 班表開放
  REMINDER:     'reminder',     // 個人提醒（簽退、確認任務、明日排班）
  TRAINING:     'training',     // 定訓
  SYSTEM:       'system',       // 系統通知（預算警報等）
};

// 結構化 log：統一格式方便在 Cloud Logging 依 stage 篩選
function _log(stage, meta) {
  console.log(JSON.stringify({ stage, ...(meta || {}) }));
}

function _dateStr(d) {
  return d.toLocaleDateString('sv-SE', { timeZone: TZ });
}

function _timeStr(d) {
  return d.toLocaleTimeString('sv-SE', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
}

// 原子性搶占：create() 在文件已存在時會失敗，藉此避免「先讀後寫」造成的競爭空隙
// （兩個重複觸發的函式實例幾乎同時執行時，仍可能都通過 read-then-write 的檢查）
async function _tryClaim(db, key) {
  try {
    await db.collection('autoNotifLog').doc(key).create({ sentAt: new Date() });
    return true;
  } catch (e) {
    return false; // 已存在 → 已有其他實例搶先標記，視為重複
  }
}

// 統一 Payload 結構：{title, body, type, icon, image, badge, tag, clickAction, url, data}
// image / clickAction / data 目前多數呼叫點留空，保留欄位供未來擴充（Rich Notification、Deep Link、已讀追蹤等）
function _buildPushPayload(type, title, body, opts) {
  opts = opts || {};
  return {
    title, body, type,
    icon:  opts.icon  || ICON_URL,
    image: opts.image || null,
    badge: opts.badge || ICON_URL,
    tag:   opts.tag   || type || null,
    clickAction: opts.clickAction || null,
    url:   opts.url   || SITE_URL,
    data:  opts.data  || {},
  };
}

// FCM data payload 的值一律要求字串；過濾掉空值並轉成字串
function _stringifyData(obj) {
  const out = {};
  Object.keys(obj).forEach(k => {
    const v = obj[k];
    if (v === null || v === undefined || v === '') return;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  });
  return out;
}

// 使用者通知偏好：pushSubscriptions.prefs.<type>，未設定視為預設允許（true）
function _prefAllows(sub, type) {
  if (!type) return true;
  if (!sub.prefs) return true;
  return sub.prefs[type] !== false;
}

// 由訂閱文件陣列過濾出有效 token，並套用使用者通知偏好設定
function _filterTokensByPref(subs, type) {
  const tokens = [];
  subs.forEach(d => {
    if (!d.fcmToken) return;
    if (!_prefAllows(d, type)) return;
    tokens.push(d.fcmToken);
  });
  return [...new Set(tokens)];
}

async function _getMemberTokens(db, memberName, type) {
  const snap = await db.collection('pushSubscriptions').where('memberName', '==', memberName).get();
  return _filterTokensByPref(snap.docs.map(d => d.data()), type);
}

async function _getAllTokens(db, type) {
  const snap = await db.collection('pushSubscriptions').get();
  return _filterTokensByPref(snap.docs.map(d => d.data()), type);
}

async function _getAdminTokens(memberUnit, type) {
  const db = getFirestore();
  const snap = await db.collection('pushSubscriptions').get();
  const subs = [];
  snap.forEach(doc => {
    const d = doc.data();
    if (!d.fcmToken) return;
    if (d.isAdmin) { subs.push(d); return; }
    if (d.isOfficer && (memberUnit === null || d.unit === memberUnit)) subs.push(d);
  });
  return _filterTokensByPref(subs, type);
}

// 發送 FCM webpush（自動依 500 上限分批）；清除失效 token；回傳逐筆結果與 messageId
async function _sendMulticast(tokens, payload) {
  if (!tokens.length) return { results: [], messageIds: [] };
  const messaging = getMessaging();
  const db = getFirestore();
  const chunks = [];
  for (let i = 0; i < tokens.length; i += 500) chunks.push(tokens.slice(i, i + 500));

  const dataFields = _stringifyData({
    type: payload.type,
    url:  payload.url,
    clickAction: payload.clickAction,
    ...(payload.data || {}),
  });

  const results = [];
  const messageIds = [];

  for (const chunk of chunks) {
    const res = await messaging.sendEachForMulticast({
      tokens: chunk,
      webpush: {
        notification: {
          title: payload.title,
          body: payload.body,
          icon:  payload.icon  || ICON_URL,
          badge: payload.badge || ICON_URL,
          ...(payload.image ? { image: payload.image } : {}),
          ...(payload.tag   ? { tag: payload.tag } : {}),
          vibrate: [200, 100, 200],
        },
        data: dataFields,
        fcmOptions: { link: payload.url || SITE_URL },
      },
    });

    // 收集所有失效 token 的查詢結果後一次性 commit，避免「fire-and-forget」造成
    // batch.commit() 在 query.then() 真正寫入前就已執行，使失效 token 從未被真正清除
    const invalidTokens = [];
    res.responses.forEach((r, idx) => {
      if (r.success) { if (r.messageId) messageIds.push(r.messageId); return; }
      if (r.error?.code === 'messaging/registration-token-not-registered' ||
          r.error?.code === 'messaging/invalid-registration-token') {
        invalidTokens.push(chunk[idx]);
      }
    });
    if (invalidTokens.length) {
      const snaps = await Promise.all(
        invalidTokens.map(t => db.collection('pushSubscriptions').where('fcmToken', '==', t).get())
      );
      const batch = db.batch();
      let hasOps = false;
      snaps.forEach(s => s.forEach(d => {
        batch.update(d.ref, { fcmToken: null, tokenInvalidatedAt: new Date() });
        hasOps = true;
      }));
      if (hasOps) await batch.commit().catch(() => {});
    }

    res.responses.forEach((r, idx) => {
      results.push({ token: chunk[idx].substring(0, 20), success: r.success, error: r.error?.code || null });
    });
  }
  return { results, messageIds };
}

// 統一寫入 pushLogs。欄位形狀完全相容既有前端讀取邏輯
// （title/body/status/target/targetMembers/successCount/failCount/sentAt/sentBy/source）。
// status 一律用 'ok'/'fail'（對齊前端 statusMeta），sentAt 一律寫入字串（對齊 fbList 的 orderBy
// 需求 —— 先前 _writeAutoNotif 只寫 createdAt 而漏寫 sentAt，導致 Firestore orderBy('sentAt')
// 直接把這些文件排除在外，所有排程自動推播的紀錄因此從未顯示在管理後台）。
async function _logPush(db, opts) {
  const now = new Date();
  const tokenCount   = opts.tokenCount   || 0;
  const successCount = opts.successCount || 0;
  const failCount    = opts.failCount    || 0;
  const status = tokenCount > 0 && successCount === 0 ? 'fail' : 'ok';
  const targetMembers = opts.targetMembers || [];
  await db.collection('pushLogs').add({
    type: opts.type,
    title: opts.title,
    body: opts.body,
    target: opts.target || (targetMembers.length ? 'members' : 'all'),
    targetMembers,
    status,
    source: opts.source || 'system',
    sentBy: opts.sentBy || '系統自動',
    tokenCount, successCount, failCount,
    messageIds: opts.messageIds || [],
    ...(opts.dedupKey ? { dedupKey: opts.dedupKey } : {}),
    ...(opts.errorMsg ? { errorMsg: opts.errorMsg } : {}),
    createdAt: now,
    sentAt: now.toLocaleString('sv-SE', { timeZone: TZ }).replace('T', ' '),
  }).catch(() => {});
}

// ── 推播：公告管理新增資料 → 自動推播對應對象 ────────────────────────
// _pushed: true 代表此公告已由其他路徑（broadcastPush / 前端手動推播）推播過，跳過避免重複
exports.onNewAnnouncement = onDocumentCreated(
  'announcements/{docId}',
  async event => {
    const data = event.data?.data();
    if (!data) return;
    if (data._pushed) return;

    const { title, body, audience, targetMembers } = data;
    if (!title || !body) return;

    const db = getFirestore();
    const type = PUSH_TYPES.ANNOUNCEMENT;
    let tokens;
    if (audience === 'admin') {
      tokens = await _getAdminTokens(null, type);
    } else if (targetMembers && targetMembers.length) {
      // 指定成員範圍（例如單位限定的廣播）：僅推給名單內成員
      const snap = await db.collection('pushSubscriptions').get();
      const subs = [];
      snap.forEach(doc => {
        const d = doc.data();
        if (d.memberName && targetMembers.includes(d.memberName)) subs.push(d);
      });
      tokens = _filterTokensByPref(subs, type);
    } else {
      // audience === 'all'：推給所有訂閱者
      tokens = await _getAllTokens(db, type);
    }

    if (!tokens.length) return;
    const payload = _buildPushPayload(type, title, body, { tag: 'announcement' });
    await _sendMulticast(tokens, payload);
  }
);

// ── 推播：新修正申請 → 通知所有管理員/承辦人 ──────────────────────────
exports.onNewCorrection = onDocumentCreated(
  'correctionRequests/{docId}',
  async event => {
    const data = event.data?.data();
    if (!data) return;
    const type = PUSH_TYPES.CORRECTION;
    const tokens = await _getAdminTokens(data.unit, type);
    const title  = '📝 新修正申請';
    const body   = `${data.memberName || '成員'} 提交了資料修正申請`;
    if (tokens.length) {
      const payload = _buildPushPayload(type, title, body, { tag: 'correction' });
      const { results, messageIds } = await _sendMulticast(tokens, payload);
      const db = getFirestore();
      await _logPush(db, {
        type, title, body, target: 'admin', source: 'auto-correction',
        tokenCount: tokens.length,
        successCount: results.filter(r => r.success).length,
        failCount: results.filter(r => !r.success).length,
        messageIds,
      });
    }
    const db  = getFirestore();
    const now = new Date();
    await db.collection('announcements').add({
      title, body,
      text: `${title}\n${body}`,
      type: 'correction',
      audience: 'admin',
      active: true, pinned: false, urgent: false,
      startDate: now.toISOString().slice(0, 10),
      endDate:   new Date(now.getTime() + 30 * 86400000).toISOString().slice(0, 10),
      createdAt: now,
      createdBy: data.memberName || '成員',
      _pushed: true,
    }).catch(() => {});
  }
);

// ── 推播：新意見回饋 → 通知所有管理員/承辦人 ──────────────────────────
exports.onNewFeedback = onDocumentCreated(
  'feedback/{docId}',
  async event => {
    const data = event.data?.data();
    if (!data) return;
    const type = PUSH_TYPES.FEEDBACK;
    const tokens = await _getAdminTokens(data.unit, type);
    const title  = '💬 新意見回饋';
    const body   = `${data.name || '成員'} 提交了意見回饋`;
    if (tokens.length) {
      const payload = _buildPushPayload(type, title, body, { tag: 'feedback' });
      const { results, messageIds } = await _sendMulticast(tokens, payload);
      const db = getFirestore();
      await _logPush(db, {
        type, title, body, target: 'admin', source: 'auto-feedback',
        tokenCount: tokens.length,
        successCount: results.filter(r => r.success).length,
        failCount: results.filter(r => !r.success).length,
        messageIds,
      });
    }
    const db  = getFirestore();
    const now = new Date();
    await db.collection('announcements').add({
      title, body,
      text: `${title}\n${body}`,
      type: 'feedback',
      audience: 'admin',
      active: true, pinned: false, urgent: false,
      startDate: now.toISOString().slice(0, 10),
      endDate:   new Date(now.getTime() + 30 * 86400000).toISOString().slice(0, 10),
      createdAt: now,
      createdBy: data.name || '成員',
      _pushed: true,
    }).catch(() => {});
  }
);

// ── 推播：廣播（HTTP Request）→ 客戶端用 fetch 直接呼叫 ──────────────
// pushTarget 支援：all / admin / member（向下相容既有欄位）/ unit（推給整個分隊）/ devices（指定 deviceId 陣列）
// 注意：呼叫端（sendManualPush / saveAnnounceForm）已自行寫入並更新 pushLogs，這裡不重複寫入避免雙重紀錄
exports.broadcastPush = onRequest({ region: REGION, cors: true, invoker: 'public' }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }

  const { title, body, requestedBy, skipAnnouncement, pushTarget, pushType, unit, deviceIds } = req.body;
  if (!title || !body) { res.status(400).json({ error: 'title and body are required' }); return; }

  const type = Object.values(PUSH_TYPES).includes(pushType) ? pushType : PUSH_TYPES.ANNOUNCEMENT;
  _log('Push Start', { fn: 'broadcastPush', pushTarget, type });

  try {
    const db  = getFirestore();
    const now = new Date();

    // 1. 先存公告記錄（_pushed: true 避免 onNewAnnouncement 重複推播）
    if (!skipAnnouncement) {
      await db.collection('announcements').add({
        title, body,
        text: `${title}\n${body}`,
        type: 'broadcast',
        audience: pushTarget === 'admin' ? 'admin' : 'all',
        active: true, pinned: false, urgent: false,
        startDate: now.toISOString().slice(0, 10),
        endDate: new Date(now.getTime() + 30 * 86400000).toISOString().slice(0, 10),
        createdAt: now,
        createdBy: requestedBy || '管理員',
        _pushed: true,
      });
    }

    // 2. 取得推播目標 token
    let uniqueTokens;
    if (pushTarget === 'admin') {
      uniqueTokens = await _getAdminTokens(null, type);
    } else if (pushTarget === 'member') {
      const { targetMember, targetMembers } = req.body;
      const names = targetMember ? [targetMember] : (targetMembers || []);
      if (!names.length) { res.status(400).json({ error: 'targetMember is required for member push' }); return; }
      const snap = await db.collection('pushSubscriptions').get();
      const subs = [];
      snap.forEach(doc => { const d = doc.data(); if (names.includes(d.memberName)) subs.push(d); });
      uniqueTokens = _filterTokensByPref(subs, type);
    } else if (pushTarget === 'unit') {
      if (!unit) { res.status(400).json({ error: 'unit is required for unit push' }); return; }
      const snap = await db.collection('pushSubscriptions').where('unit', '==', unit).get();
      uniqueTokens = _filterTokensByPref(snap.docs.map(d => d.data()), type);
    } else if (pushTarget === 'devices') {
      if (!Array.isArray(deviceIds) || !deviceIds.length) { res.status(400).json({ error: 'deviceIds is required for devices push' }); return; }
      const snap = await db.collection('pushSubscriptions').get();
      const subs = [];
      snap.forEach(doc => { const d = doc.data(); if (deviceIds.includes(d.deviceId)) subs.push(d); });
      uniqueTokens = _filterTokensByPref(subs, type);
    } else {
      uniqueTokens = await _getAllTokens(db, type);
    }
    if (!uniqueTokens.length) {
      _log('Push Finish', { fn: 'broadcastPush', tokenCount: 0 });
      res.json({ status: 'no_tokens', count: 0 });
      return;
    }
    _log('Query Token', { fn: 'broadcastPush', tokenCount: uniqueTokens.length });

    // 3. 發推播
    const payload = _buildPushPayload(type, title, body);
    const { results, messageIds } = await _sendMulticast(uniqueTokens, payload);
    const successCount = results.filter(r => r.success).length;
    const failCount    = results.filter(r => !r.success).length;
    // 全部發送失敗時視為整體失敗，讓呼叫端（client）知道要重試，而不是誤判為已送達
    const allFailed = uniqueTokens.length > 0 && successCount === 0;

    _log(allFailed ? 'Failure' : 'Success', { fn: 'broadcastPush', successCount, failCount });

    await db.collection('broadcastRequests').add({
      title, body, status: allFailed ? 'fail' : 'sent',
      createdBy: requestedBy || '管理員',
      createdAt: now, sentAt: now,
      recipientCount: uniqueTokens.length,
      fcmResult: results, messageIds,
    });

    if (allFailed) {
      res.status(502).json({ error: results[0]?.error || 'all recipients failed', successCount, failCount });
      return;
    }
    res.json({ status: 'sent', count: uniqueTokens.length, successCount, failCount, messageIds });
  } catch (err) {
    console.error('broadcastPush error:', err);
    res.status(500).json({ error: err.message || 'internal error' });
  }
});

// ══════════════════════════════════════════════════════════════════════
// ── 排程自動通知 ────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════

// ── 1. 每日 20:00：明日排班 + 公差提醒（合併為單一排程）────────────────
async function _scheduleTomorrowReminder() {
    const db   = getFirestore();
    const type = PUSH_TYPES.REMINDER;
    const now  = new Date();
    const tomorrow = _dateStr(new Date(now.getTime() + 86400000));

    // ── 1a. 排班提醒 ──────────────────────────────────────────────────
    const dutyDedupKey = `duty-tomorrow-${tomorrow}`;
    if (await _tryClaim(db, dutyDedupKey)) {
      const dutySnap = await db.collection('dutySchedule').where('date', '==', tomorrow).get();
      if (!dutySnap.empty) {
        const memberMap = {};
        dutySnap.forEach(doc => {
          const d = doc.data();
          if (!d.memberName) return;
          if (!memberMap[d.memberName]) memberMap[d.memberName] = [];
          memberMap[d.memberName].push(`${d.start || ''}～${d.end || ''}`);
        });
        const title = '📅 明日排班提醒';
        for (const memberName of Object.keys(memberMap)) {
          const shifts = memberMap[memberName].join('、');
          const body   = `您明日（${tomorrow}）有排班：${shifts}，請準時出勤。`;
          const tokens = await _getMemberTokens(db, memberName, type);
          const payload = _buildPushPayload(type, title, body, { tag: 'duty-tomorrow' });
          const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
          await _logPush(db, {
            type, title, body, target: 'members', targetMembers: [memberName],
            source: 'auto-duty-tomorrow', dedupKey: `${dutyDedupKey}-${memberName}`,
            tokenCount: tokens.length,
            successCount: results.filter(r => r.success).length,
            failCount:    results.filter(r => !r.success).length,
            messageIds,
          });
        }
        _log('Finish', { fn: 'scheduleTomorrowReminder/duty', tomorrow, memberCount: Object.keys(memberMap).length });
      }
    }

    // ── 1b. 公差提醒 ──────────────────────────────────────────────────
    const gongchaBatchKey = `gongcha-tomorrow-${tomorrow}`;
    if (await _tryClaim(db, gongchaBatchKey)) {
      const gSnap = await db.collection('gongchaMissions').where('date', '==', tomorrow).get();
      if (!gSnap.empty) {
        const missions = gSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        let totalSent  = 0;
        for (const mission of missions) {
          const registrants = mission.registrants || [];
          if (!registrants.length) continue;
          const timeStr = mission.time
            ? `，時間 ${mission.time}${mission.endTime ? '～' + mission.endTime : ''}`
            : '';
          const locStr = mission.location ? `，地點：${mission.location}` : '';
          const title  = '📋 明日公差提醒';
          for (const reg of registrants) {
            const memberName = reg.name;
            if (!memberName) continue;
            const dedupKey = `${gongchaBatchKey}-${mission.id}-${memberName}`;
            if (!(await _tryClaim(db, dedupKey))) continue;
            const body   = `您明日（${tomorrow}）有公差任務：${mission.title || '（未命名）'}${timeStr}${locStr}，請準時出席。`;
            const tokens = await _getMemberTokens(db, memberName, type);
            const payload = _buildPushPayload(type, title, body, { tag: 'gongcha-tomorrow' });
            const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
            await _logPush(db, {
              type, title, body, target: 'members', targetMembers: [memberName],
              source: 'auto-gongcha-tomorrow', dedupKey,
              tokenCount: tokens.length,
              successCount: results.filter(r => r.success).length,
              failCount:    results.filter(r => !r.success).length,
              messageIds,
            });
            totalSent++;
          }
        }
        _log('Finish', { fn: 'scheduleTomorrowReminder/gongcha', tomorrow, missions: missions.length, totalSent });
      }
    }

    // ── 1c. 定訓提醒 ──────────────────────────────────────────────────
    const trainingDedupKey = `training-tomorrow-${tomorrow}`;
    if (await _tryClaim(db, trainingDedupKey)) {
      const tSnap = await db.collection('trainingSchedule').where('date', '==', tomorrow).get();
      if (!tSnap.empty) {
        const titles  = tSnap.docs.map(d => d.data().topic || '定訓').join('、');
        const title   = '🔔 明天有定訓！';
        const body    = `${tomorrow} ${titles}，請準時出席`;
        const tokens  = await _getAllTokens(db, PUSH_TYPES.TRAINING);
        const payload = _buildPushPayload(PUSH_TYPES.TRAINING, title, body, { tag: 'training-tomorrow' });
        const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
        await _logPush(db, {
          type: PUSH_TYPES.TRAINING, title, body, target: 'all',
          source: 'auto-training-tomorrow', dedupKey: trainingDedupKey,
          tokenCount: tokens.length,
          successCount: results.filter(r => r.success).length,
          failCount:    results.filter(r => !r.success).length,
          messageIds,
        });
        _log('Finish', { fn: 'scheduleTomorrowReminder/training', tomorrow, tokenCount: tokens.length });
      }
    }
}

// ── 3. 每小時：班次結束後 1 小時未簽退者通知 ─────────────────────────
async function _scheduleNoSignoutReminder() {
    const db  = getFirestore();
    const type = PUSH_TYPES.REMINDER;

    const now = new Date();
    const today = _dateStr(now);

    // end 在 60～120 分鐘前（配合每小時間隔）
    const loStr = _timeStr(new Date(now.getTime() - 120 * 60000));
    const hiStr = _timeStr(new Date(now.getTime() -  60 * 60000));

    const snap = await db.collection('dutySchedule').where('date', '==', today).get();
    const targets = [];
    snap.forEach(doc => {
      const d = doc.data();
      if (!d.end || !d.memberName) return;
      if (d.end >= loStr && d.end <= hiStr) targets.push(d);
    });

    for (const d of targets) {
      const dedupKey = `duty-nosignout-${today}-${d.end}-${d.memberName}`;
      if (!(await _tryClaim(db, dedupKey))) continue;

      const attSnap = await db.collection('attendance')
        .where('date', '==', today)
        .where('memberName', '==', d.memberName)
        .get();
      const hasCheckin  = !attSnap.empty && attSnap.docs.some(doc => doc.data().checkinTime);
      const hasCheckout = !attSnap.empty && attSnap.docs.some(doc => doc.data().checkoutTime);
      if (!hasCheckin || hasCheckout) continue;

      const title = '🔔 請記得簽退';
      const body  = `您今日 ${d.end} 的班次已結束超過 1 小時，請確認是否已簽退。`;
      const tokens = await _getMemberTokens(db, d.memberName, type);
      const payload = _buildPushPayload(type, title, body, { tag: 'duty-nosignout' });
      const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
      await _logPush(db, {
        type, title, body, target: 'members', targetMembers: [d.memberName],
        source: 'auto-duty-nosignout', dedupKey,
        tokenCount: tokens.length,
        successCount: results.filter(r => r.success).length,
        failCount: results.filter(r => !r.success).length,
        messageIds,
      });
    }
}

// ── 4. 每月 20 日 09:00：開放下月排班通知 ────────────────────────────
async function _scheduleMonthlyScheduleOpen() {
    const db  = getFirestore();
    const type = PUSH_TYPES.SCHEDULE;

    const now = new Date();
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const ym  = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}`;
    const dedupKey = `monthly-open-${ym}`;

    if (!(await _tryClaim(db, dedupKey))) return;

    const title = '📋 下月班表開放排班';
    const body  = `${ym} 班表已開放，請盡快完成排班登記。`;
    const tokens = await _getAllTokens(db, type);
    const payload = _buildPushPayload(type, title, body, { tag: 'monthly-open' });
    const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
    await _logPush(db, {
      type, title, body, target: 'all', source: 'auto-monthly-open', dedupKey,
      tokenCount: tokens.length,
      successCount: results.filter(r => r.success).length,
      failCount: results.filter(r => !r.success).length,
      messageIds,
    });
    _log('Finish', { fn: 'scheduleMonthlyScheduleOpen', ym, tokenCount: tokens.length });
}

// ── 5. 每月 1 日 09:00：確認任務提醒 ─────────────────────────────────
async function _scheduleMonthlyConfirmTask() {
    const db  = getFirestore();
    const type = PUSH_TYPES.REMINDER;

    const now = new Date();
    const ym  = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const dedupKey = `monthly-confirm-${ym}`;

    if (!(await _tryClaim(db, dedupKey))) return;

    const title = '✅ 請確認本月任務';
    const body  = `${ym} 已開始，請確認本月班表與任務是否有問題。`;
    const tokens = await _getAllTokens(db, type);
    const payload = _buildPushPayload(type, title, body, { tag: 'monthly-confirm' });
    const { results, messageIds } = tokens.length ? await _sendMulticast(tokens, payload) : { results: [], messageIds: [] };
    await _logPush(db, {
      type, title, body, target: 'all', source: 'auto-monthly-confirm', dedupKey,
      tokenCount: tokens.length,
      successCount: results.filter(r => r.success).length,
      failCount: results.filter(r => !r.success).length,
      messageIds,
    });
    _log('Finish', { fn: 'scheduleMonthlyConfirmTask', ym, tokenCount: tokens.length });
}

// ── Cloud Billing 預算警報 → 設定鎖定狀態 ────────────────────────────
// GCP Console 設定：Pub/Sub → 訂閱 → 建立推送訂閱
//   → Topic：billing-budget-alerts
//   → 傳遞方式：推送（Push）
//   → 端點 URL：https://onbudgetalert-<hash>-de.a.run.app（部署後取得）
exports.onBudgetAlert = onRequest(
  { region: REGION, cors: false, invoker: 'public' },
  async (req, res) => {
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }

    const db  = getFirestore();
    const now = new Date();
    const todayStr = now.toLocaleDateString('sv-SE', { timeZone: TZ });

    // Pub/Sub 推送格式：{ message: { data: '<base64>', attributes: {} }, subscription: '...' }
    let data = {};
    try {
      const msg = req.body?.message;
      if (msg?.data) {
        data = JSON.parse(Buffer.from(msg.data, 'base64').toString());
      } else if (msg?.json) {
        data = msg.json;
      }
    } catch(e) { console.error('onBudgetAlert: parse error', e); res.status(400).send('parse error'); return; }

    const threshold    = data.alertThresholdExceeded ?? 0;
    const costAmount   = data.costAmount   ?? 0;
    const budgetAmount = data.budgetAmount ?? 0;
    const currency     = data.currencyCode ?? 'USD';
    const pct          = budgetAmount > 0
      ? Math.round((costAmount / budgetAmount) * 100)
      : Math.round(threshold * 100);
    const locked = threshold >= 0.9;

    await db.collection('settings').doc('dailyUsage').set({
      date: todayStr, locked, pct,
      costAmount, budgetAmount, currency,
      alertThreshold: threshold,
      alertSource: 'billing',
      updatedAt: now,
    }, { merge: true }); // merge:true 保留 readsToday/writesToday/deletesToday 欄位

    console.log(`onBudgetAlert: threshold=${threshold} cost=${costAmount}/${budgetAmount} ${currency} locked=${locked}`);

    if (locked) {
      const dedupKey = `budget-lock-${todayStr}-${Math.round(threshold * 100)}`;
      if (await _tryClaim(db, dedupKey)) {
        const type = PUSH_TYPES.SYSTEM;
        const title = '⚠️ Firestore 費用預算警報';
        const body  = `費用已達預算 ${pct}%（${currency} ${costAmount.toFixed(2)} / ${budgetAmount.toFixed(2)}），部分功能已鎖定。`;
        const tokens = await _getAdminTokens(null, type);
        if (tokens.length) {
          const payload = _buildPushPayload(type, title, body, { tag: 'budget-alert' });
          const { results, messageIds } = await _sendMulticast(tokens, payload);
          await _logPush(db, {
            type, title, body, target: 'admin', source: 'auto-budget-alert', dedupKey,
            tokenCount: tokens.length,
            successCount: results.filter(r => r.success).length,
            failCount: results.filter(r => !r.success).length,
            messageIds,
          });
        }
      }
    }
    res.status(200).send('ok');
  }
);

// ── 每小時：主動查詢 Cloud Billing 匯出（BigQuery）取得當月即時費用 ─────
// onBudgetAlert 只有跨過警報門檻才會觸發，數字可能是很久以前的舊快照；
// 這支改成定時主動查詢，讓 costAmount 貼近 Firebase Console 顯示的即時金額。
// budgetAmount / currency 沿用 onBudgetAlert 上次寫入的值（merge，不覆蓋）。
//
// 前置設定（GCP Console，一次性，需自行操作）：
//   1. 帳單 → 帳單匯出 → 詳細使用費用匯出 → 建立 BigQuery 資料集（例如 billing_export）
//   2. IAM → 把本專案 Cloud Functions 執行服務帳戶
//      （預設是 <PROJECT_NUMBER>-compute@developer.gserviceaccount.com）
//      加到該 BigQuery 資料集角色「BigQuery 資料檢視者」，並在專案層級授予「BigQuery 工作使用者」
//   3. 在 functions/.env 設定 BILLING_BQ_PROJECT / BILLING_BQ_DATASET / BILLING_BQ_TABLE
//      （BILLING_BQ_TABLE 格式通常是 gcp_billing_export_v1_<BILLING_ACCOUNT_ID>）
const { BigQuery } = require('@google-cloud/bigquery');

const BILLING_BQ_PROJECT = process.env.BILLING_BQ_PROJECT || '';
const BILLING_BQ_DATASET = process.env.BILLING_BQ_DATASET || '';
const BILLING_BQ_TABLE   = process.env.BILLING_BQ_TABLE   || '';

async function _scheduleBillingCostSync() {
    if (!BILLING_BQ_PROJECT || !BILLING_BQ_DATASET || !BILLING_BQ_TABLE) {
      console.warn('scheduleBillingCostSync: BILLING_BQ_* 尚未設定於 functions/.env，略過');
      return;
    }

    const db  = getFirestore();
    const now = new Date();
    const todayStr = _dateStr(now);
    const invoiceMonth = now.toLocaleDateString('sv-SE', { timeZone: TZ }).slice(0, 7).replace('-', ''); // YYYYMM

    const bigquery = new BigQuery({ projectId: BILLING_BQ_PROJECT });
    const query = `
      SELECT
        SUM(cost) + IFNULL(SUM((SELECT SUM(c.amount) FROM UNNEST(credits) AS c)), 0) AS total_cost,
        ANY_VALUE(currency) AS currency
      FROM \`${BILLING_BQ_PROJECT}.${BILLING_BQ_DATASET}.${BILLING_BQ_TABLE}\`
      WHERE project.id = @gcpProjectId
        AND invoice.month = @invoiceMonth
    `;

    let rows;
    try {
      [rows] = await bigquery.query({
        query,
        params: { gcpProjectId: process.env.GCLOUD_PROJECT || 'rescue-volunteer-a33f1', invoiceMonth },
      });
    } catch (e) {
      console.error('scheduleBillingCostSync: BigQuery 查詢失敗', e);
      return;
    }

    const costAmount = Number(rows?.[0]?.total_cost || 0);
    const currency   = rows?.[0]?.currency || 'USD';

    const snap = await db.collection('settings').doc('dailyUsage').get();
    const budgetAmount = snap.exists ? Number(snap.data().budgetAmount || 0) : 0;
    const pct    = budgetAmount > 0 ? Math.round((costAmount / budgetAmount) * 100) : 0;
    const locked = pct >= 90;

    await db.collection('settings').doc('dailyUsage').set({
      date: todayStr, locked, pct, costAmount, currency,
      alertSource: 'bigquery-scheduled',
      updatedAt: now,
    }, { merge: true }); // merge:true 保留 budgetAmount/readsToday 等既有欄位

    _log('Finish', { fn: 'scheduleBillingCostSync', costAmount, currency, pct });
}

// ── 每日 03:00：清理舊資料與孤兒訂閱，控制儲存費用 ────────────────────
async function _scheduleDailyCleanup() {
    const db  = getFirestore();

    const cutoff = new Date(Date.now() - 90 * 86400000); // 90 天前

    const COLS = ['loginLogs', 'changelogs', 'announcements', 'pushLogs', 'autoNotifLog', 'broadcastRequests'];
    let total = 0;

    for (const col of COLS) {
      let snap;
      try {
        snap = await db.collection(col).where('createdAt', '<', cutoff).limit(400).get();
      } catch (_) {
        // autoNotifLog 用 sentAt
        snap = await db.collection(col).where('sentAt', '<', cutoff).limit(400).get().catch(() => null);
        if (!snap) continue;
      }
      if (snap.empty) continue;

      const batch = db.batch();
      snap.forEach(doc => batch.delete(doc.ref));
      await batch.commit().catch(() => {});
      total += snap.size;
      console.log(`cleanup ${col}: deleted ${snap.size}`);
    }

    // 清除 30 天以上未重新訂閱的孤兒訂閱（fcmToken 已失效，長期沒有再次取得新 token）
    {
      const orphanCutoff = new Date(Date.now() - 30 * 86400000);
      const snap = await db.collection('pushSubscriptions').where('fcmToken', '==', null).get();
      const batch = db.batch();
      let n = 0;
      snap.forEach(doc => {
        const d = doc.data();
        const ts = (d.tokenInvalidatedAt && d.tokenInvalidatedAt.toDate && d.tokenInvalidatedAt.toDate())
                || (d.grantedAt && d.grantedAt.toDate && d.grantedAt.toDate());
        if (ts && ts < orphanCutoff) { batch.delete(doc.ref); n++; }
      });
      if (n) await batch.commit().catch(() => {});
      if (n) console.log(`cleanup pushSubscriptions orphans: deleted ${n}`);
    }

    // 清除 pushLogs 中 status 仍為 pending 且建立時間超過 1 天的卡住紀錄
    {
      const stuckCutoff = new Date(Date.now() - 86400000);
      const snap = await db.collection('pushLogs').where('status', '==', 'pending').get().catch(() => null);
      if (snap && !snap.empty) {
        const batch = db.batch();
        let n = 0;
        snap.forEach(doc => {
          const d = doc.data();
          const ts = d.createdAt && d.createdAt.toDate ? d.createdAt.toDate() : null;
          if (ts && ts < stuckCutoff) { batch.update(doc.ref, { status: 'fail', errorMsg: '自動清理：超過 24 小時未完成' }); n++; }
        });
        if (n) await batch.commit().catch(() => {});
        if (n) console.log(`cleanup pushLogs stuck-pending: marked fail ${n}`);
      }
    }

    // 清理 30 天前的 usageStats 日期文件
    const cutoffDate = new Date(Date.now() - 30 * 86400000)
      .toLocaleDateString('sv-SE', { timeZone: TZ });
    const usageSnap = await db.collection('usageStats').get().catch(() => null);
    if (usageSnap) {
      for (const doc of usageSnap.docs) {
        if (doc.id < cutoffDate) {
          await doc.ref.delete().catch(() => {});
          total++;
        }
      }
    }

    console.log(`scheduleDailyCleanup: total deleted ${total}`);
}

// scheduleUsageMonitor 已移除：改由前端 fb* 函式自計數器累積，
// 每 5 分鐘 flush 至 usageStats/{date}，與 Firebase Console 數字同源。

// ══════════════════════════════════════════════════════════════════════
// ── 統一排程：每小時執行一次，依台北時間決定要跑哪些工作 ───────────────
//    原本 6 個 Cloud Scheduler 工作合併為 1 個（免費額度每帳戶 3 個，超過每個每月收費）
//    每項工作各自 try/catch，任一失敗不影響其他工作
// ══════════════════════════════════════════════════════════════════════
const BILLING_SYNC_EVERY_HOURS = 6; // 費用同步：每 6 小時一次（帳單匯出本身就有數小時延遲）

exports.scheduleHourly = onSchedule(
  { schedule: '0 * * * *', timeZone: TZ, region: REGION, timeoutSeconds: 540 },
  async () => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, hour: 'numeric', day: 'numeric', hourCycle: 'h23',
    }).formatToParts(new Date()).map(p => [p.type, p.value]));
    const hour = parseInt(parts.hour, 10) % 24;
    const day  = parseInt(parts.day, 10);

    const tasks = [['scheduleNoSignoutReminder', _scheduleNoSignoutReminder]];          // 每小時
    if (hour % BILLING_SYNC_EVERY_HOURS === 0) tasks.push(['scheduleBillingCostSync', _scheduleBillingCostSync]);
    if (hour === 3)  tasks.push(['scheduleDailyCleanup', _scheduleDailyCleanup]);       // 每天 03:00
    if (hour === 20) tasks.push(['scheduleTomorrowReminder', _scheduleTomorrowReminder]); // 每天 20:00
    if (hour === 9 && day === 1)  tasks.push(['scheduleMonthlyConfirmTask', _scheduleMonthlyConfirmTask]);   // 每月 1 日 09:00
    if (hour === 9 && day === 20) tasks.push(['scheduleMonthlyScheduleOpen', _scheduleMonthlyScheduleOpen]); // 每月 20 日 09:00

    _log('Start', { fn: 'scheduleHourly', hour, day, tasks: tasks.map(t => t[0]) });
    for (const [name, fn] of tasks) {
      try { await fn(); }
      catch (e) { console.error(`scheduleHourly: ${name} 失敗`, e); }
    }
  }
);
