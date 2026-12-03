/************************************************************
 * NEW SMS VERIFICATION SYSTEM
 * Google Apps Script Backend
 ************************************************************/

const SPREADSHEET_ID = 'PASTE_YOUR_SPREADSHEET_ID_HERE';
const DRIVE_FOLDER_ID = 'PASTE_YOUR_PRIVATE_DRIVE_FOLDER_ID_HERE';

const REQUIRED_PAYMENT_AMOUNT = [
  100, 200, 300, 400, 500, 600, 700, 800, 900, 1000
];

const CONFIG = {
  TIME_ZONE: 'Africa/Nairobi',
  RESERVATION_MINUTES: 10,
  IMPORT_BATCH_SIZE: 2000,
  MAX_XML_BYTES: 45 * 1024 * 1024,
  SENDERS: {
    MPESA: /^(MPESA|M-PESA|MPESAKE|SAFARICOM)$/i,
    AIRTEL: /^(AIRTEL|AIRTELMONEY|AIRTEL MONEY)$/i,
    EQUITEL: /^(EQUITEL|EQUITEL MONEY)$/i,
    KCB: /^(KCB|KCBMOBILE|KCB BANK)$/i,
    MCOOP: /^(MCOOP|MCO-OP|MCOOPCASH|COOPBANK)$/i
  },
  ELIGIBLE_STATUSES: ['AVAILABLE', 'UNUSED'],
  SHEETS: {
    SETTINGS: 'SETTINGS',
    SMS: 'SMS_RECORDS',
    LOG: 'VERIFICATION_LOG',
    RENEWALS: 'Renewals',
    LEDGER: '_ISSUANCE_LEDGER'
  }
};

const HEADERS = {
  SMS: ['Sender','SMS Date','SMS Type','Message Body','Backup File ID','Backup File Name','Imported At','Record Fingerprint'],
  LOG: ['Verification ID','Submitted SMS','Verification Result','Matched Sender','Matched SMS Date','Verification Time','Reason'],
  RENEWALS: ['Renewal Code','Days','Status','Amount'],
  LEDGER: ['Fingerprint','Renewal Code','Days','Amount','Status','Reservation Token','Created At','Completed At','Matched Sender','SMS Date']
};

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('SMS Verification')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function getDatabase_() {
  if (!SPREADSHEET_ID || SPREADSHEET_ID === 'PASTE_YOUR_SPREADSHEET_ID_HERE') {
    throw new Error('Spreadsheet ID is not configured.');
  }
  try {
    return SpreadsheetApp.openById(SPREADSHEET_ID);
  } catch (e) {
    throw new Error('Cannot access the configured spreadsheet. Check its ID and permissions.');
  }
}

function initializeSystem() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ss = getDatabase_();
    ensureSheet_(ss, CONFIG.SHEETS.SETTINGS, []);
    ensureSheet_(ss, CONFIG.SHEETS.SMS, HEADERS.SMS);
    ensureSheet_(ss, CONFIG.SHEETS.LOG, HEADERS.LOG);
    ensureSheet_(ss, CONFIG.SHEETS.RENEWALS, HEADERS.RENEWALS);
    ensureSheet_(ss, CONFIG.SHEETS.LEDGER, HEADERS.LEDGER);
    return {success:true, message:'System initialized successfully.'};
  } finally {
    lock.releaseLock();
  }
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (headers.length) {
    const existing = sheet.getRange(1,1,1,headers.length).getValues()[0];
    if (existing.every(v => v === '')) {
      sheet.getRange(1,1,1,headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
    } else {
      headers.forEach((header,i) => {
        if (String(existing[i]).trim() !== header) {
          throw new Error('Incorrect header in '+name+', column '+(i+1)+'. Expected: '+header);
        }
      });
    }
  }
  return sheet;
}

/**
 * Finds the newest XML file by Drive last-updated time.
 * Called during verification and by the one-minute trigger.
 */
function checkForNewBackup() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return {success:false,message:'Import is currently running.'};
  try {
    const folder = getBackupFolder_();
    const files = [];
    const iterator = folder.getFiles();
    while (iterator.hasNext()) {
      const file = iterator.next();
      if (/\.xml$/i.test(file.getName())) files.push(file);
    }
    if (!files.length) return {success:true,imported:false,message:'No XML backup found.'};

    files.sort((a,b) => b.getLastUpdated().getTime() - a.getLastUpdated().getTime());
    const latest = files[0];
    const props = PropertiesService.getScriptProperties();
    const previousId = props.getProperty('LAST_XML_ID');
    const previousUpdated = Number(props.getProperty('LAST_XML_UPDATED') || 0);
    const updated = latest.getLastUpdated().getTime();

    if (previousId === latest.getId() && previousUpdated === updated) {
      return {success:true,imported:false,message:'Backup already imported.'};
    }

    importXmlFile_(latest);
    props.setProperties({LAST_XML_ID:latest.getId(), LAST_XML_UPDATED:String(updated)});
    return {success:true,imported:true,file:latest.getName()};
  } catch (e) {
    console.error(e);
    return {success:false,message:'Backup import failed. Previous records were retained where possible.'};
  } finally {
    lock.releaseLock();
  }
}

function getBackupFolder_() {
  if (!DRIVE_FOLDER_ID || DRIVE_FOLDER_ID === 'PASTE_YOUR_PRIVATE_DRIVE_FOLDER_ID_HERE') {
    throw new Error('Drive folder ID is not configured.');
  }
  try {
    return DriveApp.getFolderById(DRIVE_FOLDER_ID);
  } catch (e) {
    throw new Error('Cannot access the private backup folder.');
  }
}

function importXmlFile_(file) {
  if (file.getSize() > CONFIG.MAX_XML_BYTES) throw new Error('XML file exceeds configured safe import size.');
  const xmlText = file.getBlob().getDataAsString('UTF-8');
  const document = XmlService.parse(xmlText);
  const root = document.getRootElement();
  const messages = [];
  collectSmsElements_(root, messages);
  if (!messages.length) throw new Error('No SMS records found in XML.');

  const now = new Date();
  const records = [];
  const fingerprints = new Set();

  messages.forEach(node => {
    const attributes = {};
    node.getAttributes().forEach(a => attributes[a.getName().toLowerCase()] = a.getValue());
    const type = Number(attributes.type);
    if (type !== 1) return; // SMS Backup & Restore: 1=inbox, 2=sent
    const sender = attributes.address || '';
    const body = attributes.body || '';
    const date = Number(attributes.date);
    if (!sender || !body || !Number.isFinite(date) || date <= 0) return;
    const smsDate = new Date(date);
    if (isNaN(smsDate.getTime())) return;
    const fingerprint = makeFingerprint_(sender, smsDate.getTime(), type, body);
    if (fingerprints.has(fingerprint)) return;
    fingerprints.add(fingerprint);
    records.push([sender,smsDate,'INCOMING',body,file.getId(),file.getName(),now,fingerprint]);
  });

  if (!records.length) throw new Error('No valid incoming SMS records found.');
  records.sort((a,b) => b[1].getTime() - a[1].getTime());
  replaceSmsRecords_(records);
}

function collectSmsElements_(element, output) {
  if (element.getName().toLowerCase() === 'sms') output.push(element);
  element.getChildren().forEach(child => collectSmsElements_(child, output));
}

/**
 * Writes a full staging sheet before swapping it into the SMS_RECORDS name.
 * This protects the currently active records if parsing or writing fails.
 */
function replaceSmsRecords_(records) {
  const ss = getDatabase_();
  const oldSheet = ss.getSheetByName(CONFIG.SHEETS.SMS);
  if (!oldSheet) throw new Error('SMS_RECORDS sheet is missing.');

  const stagingName = '_SMS_IMPORT_STAGING';
  const backupName = '_SMS_RECORDS_OLD';
  let staging = ss.getSheetByName(stagingName);
  if (staging) ss.deleteSheet(staging);
  staging = ss.insertSheet(stagingName);

  try {
    staging.getRange(1,1,1,HEADERS.SMS.length).setValues([HEADERS.SMS]);
    staging.setFrozenRows(1);
    for (let i=0; i<records.length; i+=CONFIG.IMPORT_BATCH_SIZE) {
      const batch = records.slice(i,i+CONFIG.IMPORT_BATCH_SIZE);
      staging.getRange(i+2,1,batch.length,HEADERS.SMS.length).setValues(batch);
    }
    SpreadsheetApp.flush();

    const existingBackup = ss.getSheetByName(backupName);
    if (existingBackup) ss.deleteSheet(existingBackup);
    oldSheet.setName(backupName);

    try {
      staging.setName(CONFIG.SHEETS.SMS);
    } catch (e) {
      ss.getSheetByName(backupName).setName(CONFIG.SHEETS.SMS);
      throw e;
    }
    ss.deleteSheet(ss.getSheetByName(backupName));
  } catch (e) {
    const current = ss.getSheetByName(CONFIG.SHEETS.SMS);
    const backup = ss.getSheetByName(backupName);
    if (!current && backup) backup.setName(CONFIG.SHEETS.SMS);
    const failed = ss.getSheetByName(stagingName);
    if (failed) ss.deleteSheet(failed);
    throw e;
  }
}

function installBackupTrigger() {
  ScriptApp.getProjectTriggers().forEach(trigger => {
    if (trigger.getHandlerFunction() === 'checkForNewBackup') ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger('checkForNewBackup').timeBased().everyMinutes(1).create();
  return 'Automatic backup checking installed.';
}

function normalizeText_(value) {
  return String(value || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g,'')
    .replace(/\u00A0/g,' ')
    .replace(/\r\n?/g,'\n')
    .trim();
}

function makeFingerprint_(sender,date,type,body) {
  const input = [normalizeText_(sender),String(date),String(type),normalizeText_(body)].join('|');
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,input,Utilities.Charset.UTF_8);
  return digest.map(b => ('0'+((b+256)%256).toString(16)).slice(-2)).join('');
}

function identifySender_(sender) {
  const value = normalizeText_(sender).toUpperCase();
  for (const key in CONFIG.SENDERS) if (CONFIG.SENDERS[key].test(value)) return key;
  return null;
}

/**
 * Conservative starter patterns. These must be validated against
 * genuine, redacted examples from each provider before production.
 */
function extractPaymentAmount_(body,provider) {
  const text = normalizeText_(body);
  const patterns = {
    MPESA: [
      /(?:you have received|received)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i,
      /(?:paid you|sent you)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i
    ],
    AIRTEL: [
      /(?:received|credited)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i,
      /you have received\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i
    ],
    EQUITEL: [/(?:received|credited)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i],
    KCB: [/(?:credited|received|deposit(?:ed)?)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i],
    MCOOP: [/(?:received|credited|deposit(?:ed)?)\s+(?:ksh|kes)\s*([\d,]+(?:\.\d{1,2})?)/i]
  };
  const found = [];
  (patterns[provider] || []).forEach(pattern => {
    const match = text.match(pattern);
    if (match) {
      const amount = Number(match[1].replace(/,/g,''));
      if (Number.isFinite(amount)) found.push(amount);
    }
  });
  const unique = [...new Set(found)];
  return unique.length === 1 ? unique[0] : null;
}

function findGenuineSms_(submitted) {
  const normalized = normalizeText_(submitted);
  if (!normalized || normalized.length < 10) return null;
  const sheet = getDatabase_().getSheetByName(CONFIG.SHEETS.SMS);
  if (!sheet) throw new Error('SMS_RECORDS sheet is missing.');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const chunkSize = 5000;
  for (let start=2; start<=lastRow; start+=chunkSize) {
    const count = Math.min(chunkSize,lastRow-start+1);
    const rows = sheet.getRange(start,1,count,8).getValues();
    for (const row of rows) {
      const sender = String(row[0] || '');
      const smsDate = row[1];
      const type = String(row[2] || '');
      const body = normalizeText_(row[3]);
      const fingerprint = String(row[7] || '');
      if (type !== 'INCOMING' || body !== normalized) continue;
      const provider = identifySender_(sender);
      if (!provider) continue;
      const calculated = makeFingerprint_(sender,new Date(smsDate).getTime(),1,row[3]);
      if (fingerprint !== calculated) continue;
      return {sender:sender,date:smsDate,body:row[3],fingerprint:fingerprint,provider:provider};
    }
  }
  return null;
}

function getEligibleRenewal_(amount,ledgerRows) {
  const sheet = getDatabase_().getSheetByName(CONFIG.SHEETS.RENEWALS);
  if (!sheet) throw new Error('Renewals sheet is missing.');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const values = sheet.getRange(2,1,lastRow-1,4).getValues();
  const issued = new Set();
  ledgerRows.forEach(row => {
    const status = String(row[4] || '').toUpperCase();
    if (status === 'RESERVED' || status === 'ISSUED') issued.add(String(row[1]));
  });

  for (const row of values) {
    const code = String(row[0] || '').trim();
    const days = Number(row[1]);
    const status = String(row[2] || '').trim().toUpperCase();
    const codeAmount = Number(row[3]);
    if (!code || !Number.isFinite(days) || days<=0) continue;
    if (!CONFIG.ELIGIBLE_STATUSES.includes(status)) continue;
    if (!Number.isFinite(codeAmount) || codeAmount !== amount) continue;
    if (issued.has(code)) continue;
    return {code:code,days:days,amount:codeAmount};
  }
  return null;
}

function verifySms(submittedSms) {
  if (typeof submittedSms !== 'string') return failure_('INVALID_SMS','Enter a complete SMS message.');
  const message = normalizeText_(submittedSms);
  if (!message || message.length > 10000) return failure_('INVALID_SMS','Invalid SMS message length.');

  // Synchronize first; never continue on an import failure.
  const importResult = checkForNewBackup();
  if (!importResult.success) return failure_('TEMPORARY_ERROR','SMS records could not be synchronized. Please try again.');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return failure_('TEMPORARY_ERROR','The service is busy. Please try again.');

  try {
    const genuine = findGenuineSms_(message);
    if (!genuine) return failure_('NOT_FOUND','This complete SMS could not be matched against imported records.');

    const provider = identifySender_(genuine.sender);
    if (!provider) return failure_('UNSUPPORTED_SENDER','This payment sender is not supported.');

    const amount = extractPaymentAmount_(genuine.body,provider);
    if (amount === null) return failure_('INVALID_AMOUNT','The received payment amount could not be identified confidently.');
    if (!REQUIRED_PAYMENT_AMOUNT.includes(amount)) return failure_('INVALID_AMOUNT','This payment amount is not permitted.');

    const ss = getDatabase_();
    const ledger = ss.getSheetByName(CONFIG.SHEETS.LEDGER);
    const lastRow = ledger.getLastRow();
    const ledgerRows = lastRow >= 2 ? ledger.getRange(2,1,lastRow-1,HEADERS.LEDGER.length).getValues() : [];

    expireReservations_(ledger,ledgerRows);
    const currentLast = ledger.getLastRow();
    const currentRows = currentLast >= 2 ? ledger.getRange(2,1,currentLast-1,HEADERS.LEDGER.length).getValues() : [];

    if (currentRows.some(row => String(row[0]) === genuine.fingerprint)) {
      return failure_('ALREADY_VERIFIED','This SMS has already been reserved or verified.');
    }

    const renewal = getEligibleRenewal_(amount,currentRows);
    if (!renewal) return failure_('NO_CODE','No eligible renewal code is available for this payment amount.');

    const token = Utilities.getUuid();
    const created = new Date();
    ledger.appendRow([genuine.fingerprint,renewal.code,renewal.days,renewal.amount,'RESERVED',token,created,'',genuine.sender,genuine.date]);
    SpreadsheetApp.flush();

    return {success:true,status:'PENDING_DISPLAY',token:token,renewalCode:renewal.code,days:renewal.days,amount:renewal.amount};
  } catch (e) {
    console.error(e);
    return failure_('TEMPORARY_ERROR','A temporary verification error occurred. Please try again.');
  } finally {
    lock.releaseLock();
  }
}

function expireReservations_(sheet,rows) {
  const now = Date.now();
  const timeout = CONFIG.RESERVATION_MINUTES*60000;
  rows.forEach((row,index) => {
    if (String(row[4]) !== 'RESERVED') return;
    const created = new Date(row[6]).getTime();
    if (Number.isFinite(created) && now-created > timeout) sheet.getRange(index+2,5).setValue('EXPIRED');
  });
}

/**
 * Client calls this after rendering the renewal code.
 * This is a best-effort display acknowledgement, not proof that a human
 * actually saw or copied the code (browsers cannot prove that).
 */
function confirmCodeDisplayed(token) {
  if (!token || typeof token !== 'string') return {success:false,message:'Invalid confirmation.'};
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return {success:false,message:'Please retry confirmation.'};
  try {
    const ss = getDatabase_();
    const ledger = ss.getSheetByName(CONFIG.SHEETS.LEDGER);
    const lastRow = ledger.getLastRow();
    if (lastRow < 2) return {success:false,message:'Reservation not found.'};
    const rows = ledger.getRange(2,1,lastRow-1,HEADERS.LEDGER.length).getValues();
    const index = rows.findIndex(row => String(row[5]) === token);
    if (index === -1) return {success:false,message:'Reservation not found.'};

    const rowNumber = index+2;
    const row = rows[index];
    if (String(row[4]) === 'ISSUED') return {success:true,message:'Already confirmed.'};
    if (String(row[4]) !== 'RESERVED') return {success:false,message:'Reservation is no longer valid.'};

    const created = new Date(row[6]).getTime();
    if (!Number.isFinite(created) || Date.now()-created > CONFIG.RESERVATION_MINUTES*60000) {
      ledger.getRange(rowNumber,5).setValue('EXPIRED');
      return {success:false,message:'Reservation expired.'};
    }

    const now = new Date();
    ledger.getRange(rowNumber,5).setValue('ISSUED');
    ledger.getRange(rowNumber,8).setValue(now);

    const log = ss.getSheetByName(CONFIG.SHEETS.LOG);
    log.appendRow([
      Utilities.getUuid(),
      '[SMS REDACTED - MATCHED RECORD]',
      'SUCCESS',
      row[8],
      row[9],
      now,
      'Renewal code successfully displayed and confirmation received.'
    ]);
    SpreadsheetApp.flush();
    return {success:true,message:'Verification completed.'};
  } catch (e) {
    console.error(e);
    return {success:false,message:'Confirmation failed. Contact the administrator.'};
  } finally {
    lock.releaseLock();
  }
}

function failure_(status,message) {
  return {success:false,status:status,message:message};
}

function manuallyImportLatestBackup() {
  return checkForNewBackup();
}
