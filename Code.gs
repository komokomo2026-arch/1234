/**
 * SMS VERIFICATION SYSTEM — NEW PROJECT
 * Configure SPREADSHEET_ID and DRIVE_FOLDER_ID before running setupSystem().
 *
 * IMPORTANT:
 * - This script does not create a spreadsheet.
 * - It creates/validates the required sheets inside the spreadsheet you specify.
 * - Google Drive folder and spreadsheet should remain private.
 */

const CONFIG = Object.freeze({
  SPREADSHEET_ID: 'PASTE_YOUR_SPREADSHEET_ID_HERE',
  DRIVE_FOLDER_ID: 'PASTE_YOUR_PRIVATE_DRIVE_FOLDER_ID_HERE',

  // Exact permitted KES amounts. Edit this list when needed.
  REQUIRED_PAYMENT_AMOUNT: [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],

  // Automatic Drive-folder check. Apps Script time triggers have a minimum
  // interval of one minute; this is the fastest supported scheduled check.
  IMPORT_CHECK_MINUTES: 1,

  SMS_SHEET: 'SMS_RECORDS',
  LOG_SHEET: 'VERIFICATION_LOG',
  RENEWALS_SHEET: 'Renewals',
  SETTINGS_SHEET: 'SETTINGS',
  LEDGER_SHEET: 'ISSUANCE_LEDGER',

  STAGING_SHEET: 'SMS_RECORDS_STAGING',
  PREVIOUS_SHEET: 'SMS_RECORDS_PREVIOUS',

  SEARCH_BATCH_SIZE: 1000,
  IMPORT_WRITE_BATCH_SIZE: 2000
});

const HEADERS = Object.freeze({
  SMS_RECORDS: [
    'Sender', 'SMS Date', 'SMS Type', 'Message Body',
    'Backup File ID', 'Backup File Name', 'Imported At', 'Record Fingerprint'
  ],
  VERIFICATION_LOG: [
    'Verification ID', 'Submitted SMS', 'Verification Result',
    'Matched Sender', 'Matched SMS Date', 'Verification Time', 'Reason'
  ],
  RENEWALS: ['Renewal Code', 'Days', 'Status', 'Amount'],
  SETTINGS: ['Setting', 'Value'],
  ISSUANCE_LEDGER: [
    'Verification ID', 'Record Fingerprint', 'Renewal Code', 'Days',
    'Amount', 'Status', 'Issued At', 'Display Confirmed At',
    'Submitted SMS', 'Matched Sender', 'Matched SMS Date'
  ]
});

const SCRIPT_PROP_LAST_FILE_ID = 'SMS_IMPORT_LAST_FILE_ID';
const SCRIPT_PROP_LAST_FILE_UPDATED = 'SMS_IMPORT_LAST_FILE_UPDATED';

/**
 * Web application entry point.
 */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('SMS Verification')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * Run once manually after configuring both IDs.
 * Creates missing sheets inside the specified spreadsheet, validates headers,
 * installs the one-minute import trigger, and performs the initial import.
 */
function setupSystem() {
  const ss = getSpreadsheet_();
  ensureSheet_(ss, CONFIG.SETTINGS_SHEET, HEADERS.SETTINGS);
  ensureSheet_(ss, CONFIG.SMS_SHEET, HEADERS.SMS_RECORDS);
  ensureSheet_(ss, CONFIG.LOG_SHEET, HEADERS.VERIFICATION_LOG);
  ensureSheet_(ss, CONFIG.RENEWALS_SHEET, HEADERS.RENEWALS);
  ensureSheet_(ss, CONFIG.LEDGER_SHEET, HEADERS.ISSUANCE_LEDGER);

  recoverImportSwap_(ss);
  installImportTrigger_();
  const importResult = syncDriveBackups();
  return {
    ok: true,
    message: 'System setup completed. ' + (importResult.message || ''),
    importResult: importResult
  };
}

/**
 * Adds the automatic import trigger if it does not already exist.
 */
function installImportTrigger_() {
  const triggers = ScriptApp.getProjectTriggers();
  const exists = triggers.some(function (t) {
    return t.getHandlerFunction() === 'syncDriveBackups';
  });
  if (!exists) {
    ScriptApp.newTrigger('syncDriveBackups')
      .timeBased()
      .everyMinutes(CONFIG.IMPORT_CHECK_MINUTES)
      .create();
  }
}

/**
 * Detects the newest XML backup and imports it when its ID or modified time
 * differs from the last successfully imported file.
 *
 * Apps Script time triggers cannot guarantee instantaneous detection.
 * With a one-minute trigger, a new file is normally detected on the next run.
 */
function syncDriveBackups() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    return { ok: false, skipped: true, message: 'Another import is already running.' };
  }

  try {
    validateConfig_();
    const ss = getSpreadsheet_();
    recoverImportSwap_(ss);

    const folder = DriveApp.getFolderById(CONFIG.DRIVE_FOLDER_ID);
    const files = folder.getFiles();
    let newest = null;

    while (files.hasNext()) {
      const file = files.next();
      if (!/\.xml$/i.test(file.getName())) continue;
      if (!newest || file.getLastUpdated().getTime() > newest.getLastUpdated().getTime()) {
        newest = file;
      }
    }

    if (!newest) {
      return { ok: true, imported: false, message: 'No XML backup found. Existing SMS records remain available.' };
    }

    const fileId = newest.getId();
    const updated = String(newest.getLastUpdated().getTime());
    const props = PropertiesService.getScriptProperties();
    const previousId = props.getProperty(SCRIPT_PROP_LAST_FILE_ID);
    const previousUpdated = props.getProperty(SCRIPT_PROP_LAST_FILE_UPDATED);

    if (fileId === previousId && updated === previousUpdated) {
      return { ok: true, imported: false, message: 'No new XML backup. Existing SMS records remain available.' };
    }
    // If the previously imported file was deleted, do not mistake an older
    // leftover XML file for a new backup. A genuinely newer/updated backup
    // must have a later modified timestamp.
    if (previousUpdated && fileId !== previousId && Number(updated) <= Number(previousUpdated)) {
      return { ok: true, imported: false, message: 'No newer XML backup detected. Existing SMS records remain available.' };
    }

    const xmlText = newest.getBlob().getDataAsString('UTF-8');
    const importedRows = parseBackupXml_(xmlText, fileId, newest.getName());

    if (!importedRows.length) {
      throw new Error('The newest XML file contains no valid incoming SMS records. The previous import was preserved.');
    }

    importedRows.sort(function (a, b) {
      return b[1].getTime() - a[1].getTime();
    });

    replaceSmsRecordsSafely_(ss, importedRows);

    // Save file state only after the new SMS records have been installed.
    props.setProperty(SCRIPT_PROP_LAST_FILE_ID, fileId);
    props.setProperty(SCRIPT_PROP_LAST_FILE_UPDATED, updated);

    return {
      ok: true,
      imported: true,
      count: importedRows.length,
      fileName: newest.getName(),
      message: 'Latest XML backup imported successfully.'
    };
  } catch (err) {
    console.error('syncDriveBackups: ' + err.stack);
    return { ok: false, imported: false, message: 'Import failed. Previous SMS records were preserved where possible.', error: safeError_(err) };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Parse SMS Backup & Restore XML. Only incoming SMS (type 1) are imported.
 */
function parseBackupXml_(xmlText, fileId, fileName) {
  const document = XmlService.parse(xmlText);
  const root = document.getRootElement();
  const elements = [];
  collectSmsElements_(root, elements);

  const importedAt = new Date();
  const rowsByFingerprint = Object.create(null);
  elements.forEach(function (el) {
    const attrs = {};
    el.getAttributes().forEach(function (a) {
      attrs[a.getName()] = a.getValue();
    });

    const sender = String(attrs.address || attrs.sender || '').trim();
    const body = String(attrs.body || '').trim();
    const type = String(attrs.type || '').trim();

    // SMS Backup & Restore uses type=1 for incoming SMS.
    if (type !== '1' || !sender || !body) return;

    const smsDate = parseSmsDate_(attrs.date || attrs.date_sent || '');
    if (!smsDate) return;

    const fingerprint = makeRecordFingerprint_(sender, smsDate, body, type);
    if (rowsByFingerprint[fingerprint]) return;

    rowsByFingerprint[fingerprint] = [
      sender,
      smsDate,
      1,
      body,
      fileId,
      fileName,
      importedAt,
      fingerprint
    ];
  });

  return Object.keys(rowsByFingerprint).map(function (key) {
    return rowsByFingerprint[key];
  });
}

function collectSmsElements_(element, output) {
  if (element.getName && element.getName().toLowerCase() === 'sms') {
    output.push(element);
    return;
  }
  const children = element.getChildren();
  children.forEach(function (child) {
    collectSmsElements_(child, output);
  });
}

function parseSmsDate_(value) {
  if (value === null || value === undefined || value === '') return null;
  let n = Number(value);
  if (isFinite(n) && n > 0) {
    // SMS Backup & Restore normally stores epoch milliseconds.
    if (n < 100000000000) n = n * 1000;
    const d = new Date(n);
    return isNaN(d.getTime()) ? null : d;
  }
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Replaces SMS_RECORDS only after the complete new import has been staged.
 * Sheet-name swap provides recovery if execution stops during replacement.
 */
function replaceSmsRecordsSafely_(ss, rows) {
  const stageName = CONFIG.STAGING_SHEET;
  const previousName = CONFIG.PREVIOUS_SHEET;

  const leftoverStage = ss.getSheetByName(stageName);
  if (leftoverStage) ss.deleteSheet(leftoverStage);

  const stage = ss.insertSheet(stageName);
  stage.getRange(1, 1, 1, HEADERS.SMS_RECORDS.length).setValues([HEADERS.SMS_RECORDS]);

  for (let offset = 0; offset < rows.length; offset += CONFIG.IMPORT_WRITE_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + CONFIG.IMPORT_WRITE_BATCH_SIZE);
    stage.getRange(offset + 2, 1, batch.length, HEADERS.SMS_RECORDS.length).setValues(batch);
  }
  stage.setFrozenRows(1);
  stage.getRange(2, 2, Math.max(rows.length, 1), 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
  stage.getRange(2, 7, Math.max(rows.length, 1), 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');

  const current = ss.getSheetByName(CONFIG.SMS_SHEET);
  const old = ss.getSheetByName(previousName);
  if (old) ss.deleteSheet(old);

  if (current) current.setName(previousName);

  try {
    stage.setName(CONFIG.SMS_SHEET);
    const previous = ss.getSheetByName(previousName);
    if (previous) ss.deleteSheet(previous);
  } catch (err) {
    const active = ss.getSheetByName(CONFIG.SMS_SHEET);
    if (active && active.getSheetId() === stage.getSheetId()) {
      // The new sheet is already active; leave it in place for recovery.
      throw err;
    }
    const oldSheet = ss.getSheetByName(previousName);
    if (!ss.getSheetByName(CONFIG.SMS_SHEET) && oldSheet) {
      oldSheet.setName(CONFIG.SMS_SHEET);
    }
    throw err;
  }
}

function recoverImportSwap_(ss) {
  const current = ss.getSheetByName(CONFIG.SMS_SHEET);
  const previous = ss.getSheetByName(CONFIG.PREVIOUS_SHEET);
  const staging = ss.getSheetByName(CONFIG.STAGING_SHEET);

  if (!current && previous) {
    previous.setName(CONFIG.SMS_SHEET);
  } else if (current && previous) {
    ss.deleteSheet(previous);
  }
  if (staging) ss.deleteSheet(staging);
}

/**
 * Main server-side verification endpoint called by Index.html.
 * It reserves one eligible renewal code but does not write VERIFICATION_LOG yet.
 * The browser confirms that the code has been rendered using acknowledgeDisplay().
 */
function verifySms(rawSmsText) {
  const submitted = String(rawSmsText === null || rawSmsText === undefined ? '' : rawSmsText);
  if (!submitted.trim()) return failure_('EMPTY', 'Paste the complete SMS message.');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return failure_('BUSY', 'The system is busy. Please try again.');
  }

  try {
    validateConfig_();
    const ss = getSpreadsheet_();
    const smsSheet = requireSheet_(ss, CONFIG.SMS_SHEET);
    const renewalsSheet = requireSheet_(ss, CONFIG.RENEWALS_SHEET);
    const ledgerSheet = requireSheet_(ss, CONFIG.LEDGER_SHEET);

    const normalizedSubmitted = normalizeSms_(submitted);
    const matched = findUnusedMatchingSms_(smsSheet, normalizedSubmitted, ledgerSheet);

    if (!matched) {
      return failure_('NOT_FOUND', 'Message not found try again later.');
    }

    if (!isIncoming_(matched.smsType)) {
      return failure_('INVALID_TYPE', 'This SMS is not an incoming message.');
    }
    if (!isSupportedSender_(matched.sender)) {
      return failure_('UNSUPPORTED_SENDER', 'This payment sender is not supported.');
    }

    const amountCents = extractReceivedAmountCents_(submitted);
    if (amountCents === null) {
      return failure_('AMOUNT_UNREADABLE', 'The received payment amount could not be confirmed.');
    }

    const allowed = CONFIG.REQUIRED_PAYMENT_AMOUNT.map(toCents_).filter(function (v) {
      return v !== null;
    });
    if (allowed.indexOf(amountCents) === -1) {
      return failure_('AMOUNT_NOT_ALLOWED', 'The payment amount is not an approved amount.');
    }

    const renewal = findEligibleRenewal_(renewalsSheet, ledgerSheet, amountCents);
    if (!renewal) {
      return failure_('NO_CODE', 'No eligible renewal code is available for this payment amount.');
    }

    const verificationId = Utilities.getUuid();
    const issuedAt = new Date();

    // The ledger reserves the SMS and renewal code immediately. This prevents
    // simultaneous users from receiving the same SMS or renewal code.
    ledgerSheet.appendRow([
      verificationId,
      matched.fingerprint,
      renewal.code,
      renewal.days,
      amountCents / 100,
      'PENDING_DISPLAY',
      issuedAt,
      '',
      submitted,
      matched.sender,
      matched.smsDate
    ]);

    return {
      ok: true,
      status: 'SUCCESS',
      verificationId: verificationId,
      renewalCode: renewal.code,
      days: renewal.days,
      amount: amountCents / 100,
      message: 'Verification successful.'
    };
  } catch (err) {
    console.error('verifySms: ' + err.stack);
    return failure_('TECHNICAL_ERROR', 'The verification service is temporarily unavailable. Please try again.');
  } finally {
    lock.releaseLock();
  }
}

/**
 * Called by the browser after the renewal code has been inserted into the page.
 * Only then is the successful verification appended to VERIFICATION_LOG.
 */
function acknowledgeDisplay(verificationId) {
  const id = String(verificationId || '').trim();
  if (!id) return { ok: false, message: 'Missing verification confirmation.' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return { ok: false, message: 'The system is busy. Please retry confirmation.' };
  }

  try {
    const ss = getSpreadsheet_();
    const ledger = requireSheet_(ss, CONFIG.LEDGER_SHEET);
    const log = requireSheet_(ss, CONFIG.LOG_SHEET);
    const row = findLedgerRowById_(ledger, id);

    if (!row) return { ok: false, message: 'Verification record not found.' };

    const status = String(ledger.getRange(row, 6).getValue() || '');
    if (status === 'DISPLAYED') {
      return { ok: true, alreadyConfirmed: true, message: 'Display already confirmed.' };
    }
    if (status !== 'PENDING_DISPLAY' && status !== 'DISPLAYED_PENDING_LOG') {
      return { ok: false, message: 'This verification cannot be confirmed.' };
    }

    const values = ledger.getRange(row, 1, 1, HEADERS.ISSUANCE_LEDGER.length).getValues()[0];
    const confirmedAt = values[7] instanceof Date ? values[7] : new Date();

    // Record a durable intermediate state. If execution stops after appending
    // the log but before finalizing the ledger, a retry checks the log first
    // and will not create a duplicate successful-verification entry.
    ledger.getRange(row, 6).setValue('DISPLAYED_PENDING_LOG');
    if (!verificationAlreadyLogged_(log, id)) {
      log.appendRow([
        values[0],
        values[8],
        'VERIFIED',
        values[9],
        values[10],
        confirmedAt,
        'Successful verification; renewal code displayed.'
      ]);
    }

    ledger.getRange(row, 6).setValue('DISPLAYED');
    ledger.getRange(row, 8).setValue(confirmedAt);

    return { ok: true, message: 'Successful verification recorded.' };
  } catch (err) {
    console.error('acknowledgeDisplay: ' + err.stack);
    return { ok: false, message: 'Could not confirm the successful verification. Please retry.' };
  } finally {
    lock.releaseLock();
  }
}


function verificationAlreadyLogged_(logSheet, verificationId) {
  const lastRow = logSheet.getLastRow();
  if (lastRow < 2) return false;
  const found = logSheet.getRange(2, 1, lastRow - 1, 1)
    .createTextFinder(verificationId)
    .matchEntireCell(true)
    .findNext();
  return !!found;
}

function findUnusedMatchingSms_(sheet, normalizedSubmitted, ledgerSheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const usedFingerprints = getIssuedFingerprintSet_(ledgerSheet);

  // Fast exact search first. If it does not locate a usable row, scan every
  // record in batches using the same normalization on every device.
  let candidateRows = [];
  try {
    const finder = sheet.getRange(2, 4, lastRow - 1, 1)
      .createTextFinder(normalizedSubmitted)
      .matchCase(false)
      .matchEntireCell(true);
    candidateRows = finder.findAll().map(function (r) { return r.getRow(); });
  } catch (ignore) {
    candidateRows = [];
  }

  let result = inspectCandidateRows_(sheet, candidateRows, normalizedSubmitted, usedFingerprints);
  if (result) return result;

  // Full authoritative fallback scan. This catches harmless Android/browser
  // differences such as Unicode normalization and whitespace representation.
  let firstUnusedCandidate = null;
  for (let start = 2; start <= lastRow; start += CONFIG.SEARCH_BATCH_SIZE) {
    const count = Math.min(CONFIG.SEARCH_BATCH_SIZE, lastRow - start + 1);
    const values = sheet.getRange(start, 1, count, 8).getValues();

    for (let i = 0; i < values.length; i++) {
      const row = values[i];
      const body = String(row[3] || '');
      if (normalizeSms_(body) !== normalizedSubmitted) continue;

      const sender = String(row[0] || '');
      const smsType = row[2];
      const smsDate = row[1] instanceof Date ? row[1] : new Date(row[1]);
      const fingerprint = String(row[7] || '') ||
        makeRecordFingerprint_(sender, smsDate, body, String(smsType));

      if (usedFingerprints[fingerprint]) continue;
      const candidate = {
        sender: sender,
        smsType: smsType,
        smsDate: smsDate,
        body: body,
        fingerprint: fingerprint
      };
      if (isIncoming_(smsType) && isSupportedSender_(sender)) return candidate;
      if (!firstUnusedCandidate) firstUnusedCandidate = candidate;
    }
  }
  return firstUnusedCandidate;
}

function inspectCandidateRows_(sheet, rows, normalizedSubmitted, used) {
  if (!rows || !rows.length) return null;
  rows.sort(function (a, b) { return b - a; });
  let firstUnusedCandidate = null;

  for (let i = 0; i < rows.length; i++) {
    const rowNumber = rows[i];
    const row = sheet.getRange(rowNumber, 1, 1, 8).getValues()[0];
    const body = String(row[3] || '');
    if (normalizeSms_(body) !== normalizedSubmitted) continue;

    const sender = String(row[0] || '');
    const smsType = row[2];
    const smsDate = row[1] instanceof Date ? row[1] : new Date(row[1]);
    const fingerprint = String(row[7] || '') ||
      makeRecordFingerprint_(sender, smsDate, body, String(smsType));

    if (used[fingerprint]) continue;
    const candidate = {
      sender: sender,
      smsType: smsType,
      smsDate: smsDate,
      body: body,
      fingerprint: fingerprint
    };
    if (isIncoming_(smsType) && isSupportedSender_(sender)) return candidate;
    if (!firstUnusedCandidate) firstUnusedCandidate = candidate;
  }
  return null;
}

function getIssuedFingerprintSet_(ledgerSheet) {
  const set = Object.create(null);
  const lastRow = ledgerSheet.getLastRow();
  if (lastRow < 2) return set;

  const values = ledgerSheet.getRange(2, 2, lastRow - 1, 1).getValues();
  values.forEach(function (r) {
    const fp = String(r[0] || '');
    if (fp) set[fp] = true;
  });
  return set;
}

function findEligibleRenewal_(sheet, ledgerSheet, amountCents) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const issuedCodes = Object.create(null);
  const ledgerLast = ledgerSheet.getLastRow();
  if (ledgerLast >= 2) {
    ledgerSheet.getRange(2, 3, ledgerLast - 1, 1).getValues().forEach(function (r) {
      const code = String(r[0] || '').trim();
      if (code) issuedCodes[code] = true;
    });
  }

  const rows = sheet.getRange(2, 1, lastRow - 1, 4).getValues();
  for (let i = 0; i < rows.length; i++) {
    const code = String(rows[i][0] || '').trim();
    const days = Number(rows[i][1]);
    const status = String(rows[i][2] === null ? '' : rows[i][2]).trim();
    const amount = toCents_(rows[i][3]);

    if (!code || !isFinite(days) || days <= 0) continue;
    if (status !== '') continue;
    if (amount === null || amount !== amountCents) continue;
    if (issuedCodes[code]) continue;

    const configured = CONFIG.REQUIRED_PAYMENT_AMOUNT.map(toCents_);
    if (configured.indexOf(amount) === -1) continue;

    return { code: code, days: days, row: i + 2 };
  }
  return null;
}

function findLedgerRowById_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  const found = sheet.getRange(2, 1, lastRow - 1, 1)
    .createTextFinder(id)
    .matchEntireCell(true)
    .findNext();
  return found ? found.getRow() : 0;
}

/**
 * Supported sender check based on the XML sender/address field.
 */
function isSupportedSender_(sender) {
  const s = String(sender || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (
    s.indexOf('MPESA') !== -1 ||
    s.indexOf('AIRTEL') !== -1 ||
    s.indexOf('EQUITEL') !== -1 ||
    s.indexOf('KCB') !== -1 ||
    s.indexOf('MCOOP') !== -1 ||
    s.indexOf('COOP') !== -1
  );
}

function isIncoming_(type) {
  return String(type).trim() === '1';
}

/**
 * Extract only an amount explicitly associated with receiving/crediting money.
 * Does not use arbitrary currency values such as balances.
 */
function extractReceivedAmountCents_(body) {
  const text = String(body || '').replace(/\u00A0/g, ' ');
  const currency = '(?:Kshs?|KES)';
  const number = '([0-9][0-9,]*(?:\\.\\d{1,2})?)';

  const patterns = [
    new RegExp('(?:you\\s+have\\s+received|received|credited|deposit(?:ed)?|paid\\s+to\\s+you)[\\s\\S]{0,70}?' + currency + '\\s*' + number, 'i'),
    new RegExp(currency + '\\s*' + number + '[\\s\\S]{0,50}?(?:received|credited|deposit)', 'i')
  ];

  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (match && match[1]) {
      const cents = toCents_(match[1].replace(/,/g, ''));
      if (cents !== null) return cents;
    }
  }
  return null;
}

function toCents_(value) {
  if (value === null || value === undefined || value === '') return null;
  const cleaned = String(value).replace(/,/g, '').replace(/[^\d.-]/g, '');
  if (!cleaned || !/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

/**
 * Consistent normalization for Android, desktop, and other browsers.
 * Only Unicode/whitespace representation differences are normalized.
 * Message content is still compared in full.
 */
function normalizeSms_(value) {
  let s = String(value || '');
  try { s = s.normalize('NFKC'); } catch (ignore) {}
  return s
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[\s\u00A0]+/g, ' ')
    .trim()
    .toLowerCase();
}

function makeRecordFingerprint_(sender, date, body, type) {
  const dateValue = date instanceof Date && !isNaN(date.getTime())
    ? String(date.getTime())
    : String(date || '');
  const source = [
    String(sender || '').trim().toUpperCase(),
    dateValue,
    normalizeSms_(body),
    String(type || '')
  ].join('|');

  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    source,
    Utilities.Charset.UTF_8
  );
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/g, '');
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);

  const currentLastColumn = Math.max(sheet.getLastColumn(), headers.length);
  const existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  const isBlank = existing.every(function (v) { return String(v || '').trim() === ''; });

  if (isBlank) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  for (let i = 0; i < headers.length; i++) {
    if (String(existing[i] || '').trim() !== headers[i]) {
      throw new Error('Header mismatch in sheet "' + name + '" at column ' + (i + 1) +
        '. Expected "' + headers[i] + '". Existing sheets were not overwritten.');
    }
  }
  return sheet;
}

function requireSheet_(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error('Required sheet is missing: ' + name + '. Run setupSystem().');
  return sheet;
}

function getSpreadsheet_() {
  validateConfig_();
  return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function validateConfig_() {
  if (!CONFIG.SPREADSHEET_ID || CONFIG.SPREADSHEET_ID.indexOf('PASTE_') === 0) {
    throw new Error('Add your private Google Spreadsheet ID to CONFIG.SPREADSHEET_ID.');
  }
  if (!CONFIG.DRIVE_FOLDER_ID || CONFIG.DRIVE_FOLDER_ID.indexOf('PASTE_') === 0) {
    throw new Error('Add your private Google Drive folder ID to CONFIG.DRIVE_FOLDER_ID.');
  }
  if (!Array.isArray(CONFIG.REQUIRED_PAYMENT_AMOUNT) || !CONFIG.REQUIRED_PAYMENT_AMOUNT.length) {
    throw new Error('Configure at least one permitted payment amount.');
  }
}

function failure_(code, message) {
  return { ok: false, status: code, message: message };
}

function safeError_(err) {
  return String(err && err.message ? err.message : err).slice(0, 400);
}

/**
 * Optional manual import function. Safe to run from the Apps Script editor.
 */
function runImportNow() {
  return syncDriveBackups();
}

/**
 * Optional diagnostic function. Does not modify records.
 */
function testConfiguration() {
  const ss = getSpreadsheet_();
  const folder = DriveApp.getFolderById(CONFIG.DRIVE_FOLDER_ID);
  return {
    spreadsheetName: ss.getName(),
    spreadsheetIdConfigured: true,
    driveFolderName: folder.getName(),
    permittedAmounts: CONFIG.REQUIRED_PAYMENT_AMOUNT
  };
}
