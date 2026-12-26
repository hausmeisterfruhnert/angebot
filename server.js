/**
 * Angebotsformular-Server für Hausmeisterservice Fruhnert
 * ------------------------------------------------------
 * Nimmt die Formulardaten entgegen und
 *   1) verschickt sie ZUVERLÄSSIG per E-Mail (SMTP) an euch  → primäre Absicherung
 *   2) legt zusätzlich Kontakt + Angebot in Lexoffice/Lexware Office an  → best effort
 *
 * Auch wenn Lexoffice mal nicht erreichbar ist, kommt die Anfrage per E-Mail an.
 * Der API-Key und alle Zugangsdaten liegen NUR in Umgebungsvariablen, nie im Code.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const nodemailer = require('nodemailer');

const app = express();

// Render & die meisten Hoster laufen hinter einem Proxy – sonst wirft
// express-rate-limit einen X-Forwarded-For-Fehler.
app.set('trust proxy', 1);

app.use(express.json({ limit: '100kb' }));

/* ------------------------------------------------------------------ *
 * CORS – nur die eigene(n) Website-Domain(s) erlauben
 * ------------------------------------------------------------------ */
const ERLAUBTE_DOMAINS = (process.env.ERLAUBTE_DOMAINS || '')
  .split(',').map(d => d.trim()).filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    if (ERLAUBTE_DOMAINS.length === 0) return callback(null, true); // Testphase
    if (!origin) return callback(null, true);
    if (ERLAUBTE_DOMAINS.includes(origin)) return callback(null, true);
    return callback(new Error('Diese Domain ist nicht freigeschaltet.'));
  }
}));

// Rate-Limiting gegen Spam / Missbrauch
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }));

// Datei-Uploads (Fotos & Co.) im Arbeitsspeicher entgegennehmen
// Erlaubt: max. 3 Dateien, je max. 10 MB, nur Fotos (JPG, PNG, WEBP, HEIC) und PDF –
// passend zum Formular („bis zu 3 Fotos oder PDFs, max. 10 MB pro Datei“).
const MAX_DATEIEN = 3;
const ERLAUBTE_DATEITYPEN = {
  'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'], 'image/webp': ['.webp'],
  'image/heic': ['.heic'], 'image/heif': ['.heif', '.heic'], 'application/pdf': ['.pdf']
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: MAX_DATEIEN, fields: 30, fieldSize: 100 * 1024 },
  fileFilter: (req, file, cb) => {
    const endung = (file.originalname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    const erlaubt = (ERLAUBTE_DATEITYPEN[file.mimetype] || []).includes(endung);
    if (!erlaubt) {
      req.abgelehnteDateien = (req.abgelehnteDateien || []).concat(file.originalname);
      return cb(null, false); // Datei überspringen, Anfrage trotzdem annehmen
    }
    cb(null, true);
  }
});

// Upload mit verständlicher Fehlermeldung statt Absturz/HTML-Fehlerseite
function dateiUpload(req, res, next) {
  upload.array('dateien', MAX_DATEIEN)(req, res, (err) => {
    if (!err) return next();
    const meldung = (err.code === 'LIMIT_FILE_SIZE') ? 'Eine Datei ist größer als 10 MB.'
      : (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') ? 'Bitte höchstens ' + MAX_DATEIEN + ' Dateien anhängen.'
      : 'Die Dateien konnten nicht verarbeitet werden.';
    console.warn('Upload abgelehnt:', err.code || err.message);
    return res.status(400).json({ erfolg: false, fehler: meldung });
  });
}

/* ------------------------------------------------------------------ *
 * Konfiguration
 * ------------------------------------------------------------------ */
const LEXOFFICE_API_KEY = process.env.LEXOFFICE_API_KEY;
const LEXOFFICE_BASE_URL = 'https://api.lexware.io/v1'; // NICHT api.lexoffice.io (veraltet)

const EMPFAENGER_EMAIL = process.env.EMPFAENGER_EMAIL || 'info@hausmeister-fruhnert.de';
const ABSENDER_EMAIL   = process.env.ABSENDER_EMAIL   || process.env.SMTP_USER;

let mailer = null;
if (process.env.SMTP_HOST) {
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || 'false') === 'true', // true bei Port 465
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    // Feste Timeouts: Falls der Mailserver hängt, bricht der Versand ab,
    // statt die ganze Anfrage (und damit Lexoffice) zu blockieren.
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000
  });
}

/* ------------------------------------------------------------------ *
 * Hilfsfunktionen
 * ------------------------------------------------------------------ */
/* Lexoffice erlaubt nur ca. 2 Anfragen pro Sekunde: alle Aufrufe nacheinander
   mit 600 ms Abstand, bei 429 (Rate limit) automatisch erneut versuchen. */
const LEX_ABSTAND_MS = 600;
let lexWarteschlange = Promise.resolve();
let lexLetzterAufruf = 0;
const warte = (ms) => new Promise(r => setTimeout(r, ms));

function lexofficeRequest(pfad, methode, body) {
  const auftrag = lexWarteschlange.then(() => lexofficeAufruf(pfad, methode, body));
  lexWarteschlange = auftrag.catch(() => {});
  return auftrag;
}

async function lexofficeAufruf(pfad, methode, body) {
  for (let versuch = 1; ; versuch++) {
    const seitLetztem = Date.now() - lexLetzterAufruf;
    if (seitLetztem < LEX_ABSTAND_MS) await warte(LEX_ABSTAND_MS - seitLetztem);
    lexLetzterAufruf = Date.now();
    const antwort = await fetch(LEXOFFICE_BASE_URL + pfad, {
      method: methode,
      headers: {
        'Authorization': 'Bearer ' + LEXOFFICE_API_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (antwort.status === 429 && versuch < 6) { await warte(1000 * versuch); continue; }
    const text = await antwort.text();
    let daten = null;
    try { daten = text ? JSON.parse(text) : null; } catch (e) { daten = { rohtext: text }; }
    if (!antwort.ok) {
      const fehler = new Error('Lexoffice-API-Fehler: ' + antwort.status);
      fehler.status = antwort.status;
      fehler.details = daten;
      throw fehler;
    }
    return daten;
  }
}

// "82194 Gröbenzell" / "Musterstr. 1" → strukturierte Adresse
function parseAdresse(strasse, plzOrt) {
  strasse = (strasse || '').trim();
  const raw = (plzOrt || '').trim();
  const m = raw.match(/(\d{4,5})\s*(.*)/);
  const plz = m ? m[1] : '';
  const ort = m ? (m[2] || '').trim() : raw;
  return { strasse, plz, ort, vollstaendig: Boolean(strasse && plz && ort) };
}

/* ------------------------------------------------------------------ *
 * Kunde in Lexoffice anlegen – so wie die Kunden dort gepflegt werden:
 *   - mit Firma:  Firmenname + Ansprechpartner (Anrede/Vorname/Nachname, E-Mail, Telefon)
 *   - ohne Firma: Privatperson mit Vorname + Nachname
 *   Adresse = Rechnungsadresse (Straße 1 / PLZ 1 / Ort 1), Telefon = Telefon 1,
 *   Formularangaben als Notiz. Gibt es den Kunden schon (gleiche E-Mail UND
 *   gleicher Name), wird er wiederverwendet und um fehlende Daten ergänzt.
 * ------------------------------------------------------------------ */
const kurz = (v, max = 100) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

function teileName(name) {
  let teile = kurz(name, 100).split(/\s+/).filter(Boolean);
  let anrede;
  if (teile.length > 1 && /^(herr|frau)$/i.test(teile[0])) {
    anrede = teile[0][0].toUpperCase() + teile[0].slice(1).toLowerCase();
    teile = teile.slice(1);
  }
  const nachname = teile.length > 1 ? teile.pop() : (teile[0] || '');
  return { anrede, vorname: teile.length ? teile.join(' ') : '', nachname };
}

function telefonFeld(tel) {
  const n = tel.replace(/[^0-9+]/g, '');
  return /^(\+49|0049|0)1[5-7]/.test(n) ? 'mobile' : 'business';
}

async function findeKontakt(email, istFirma, firmenname, nachname) {
  try {
    const r = await lexofficeRequest('/contacts?customer=true&email=' + encodeURIComponent(email), 'GET');
    const liste = r && Array.isArray(r.content) ? r.content : [];
    const gleich = (x, y) => String(x || '').trim().toLowerCase() === String(y || '').trim().toLowerCase();
    return liste.find(c => istFirma
      ? (c.company && gleich(c.company.name, firmenname))
      : (c.person && gleich(c.person.lastName, nachname))) || null;
  } catch (e) {
    console.warn('Kontaktsuche fehlgeschlagen, lege neuen Kontakt an:', e.status || e.message);
    return null;
  }
}

async function ergaenzeKontakt(id, { telefon, adr, notiz }) {
  const k = await lexofficeRequest('/contacts/' + id, 'GET');
  let geaendert = false;
  k.addresses = k.addresses || {};
  const billing = (k.addresses.billing || [])[0];
  if (adr && !(billing && billing.street && billing.zip && billing.city)) { k.addresses.billing = [adr]; geaendert = true; }
  if (telefon) {
    k.phoneNumbers = k.phoneNumbers || {};
    if (!Object.values(k.phoneNumbers).flat().includes(telefon)) {
      const f = telefonFeld(telefon); k.phoneNumbers[f] = [...(k.phoneNumbers[f] || []), telefon]; geaendert = true;
    }
  }
  if (notiz) { k.note = ((k.note ? k.note + '\n\n' : '') + notiz).slice(0, 1000); geaendert = true; }
  if (!k.addresses.billing && !k.addresses.shipping) delete k.addresses;
  if (geaendert) await lexofficeRequest('/contacts/' + id, 'PUT', k);
  const b = (k.addresses && k.addresses.billing || [])[0];
  return !!(b && b.zip && b.city);
}

async function legeKontaktAn({ name, firma, email, telefon, adresse, notiz }) {
  const istFirma = !!firma;
  const { anrede, vorname, nachname } = teileName(name);
  const tel = kurz(telefon, 30);
  const adr = adresse.vollstaendig
    ? { street: kurz(adresse.strasse), zip: kurz(adresse.plz, 10), city: kurz(adresse.ort, 80), countryCode: 'DE' } : null;

  const vorhanden = await findeKontakt(email, istFirma, kurz(firma), nachname);
  if (vorhanden) {
    let hatAdresse = false;
    try { hatAdresse = await ergaenzeKontakt(vorhanden.id, { telefon: tel, adr, notiz }); }
    catch (e) { console.warn('Kunde konnte nicht ergänzt werden:', e.status || e.message, e.details ? JSON.stringify(e.details) : ''); }
    console.log('Vorhandenen Kunden verwendet und ergänzt:', vorhanden.id);
    return { contactId: vorhanden.id, hatAdresse };
  }

  const payload = { version: 0, roles: { customer: {} }, emailAddresses: { business: [email] } };
  if (istFirma) {
    payload.company = { name: kurz(firma) };
    if (nachname) {
      payload.company.contactPersons = [{
        salutation: anrede, firstName: vorname || undefined, lastName: nachname, primary: true,
        emailAddress: email, phoneNumber: tel || undefined
      }];
    }
  } else {
    payload.person = { salutation: anrede, firstName: vorname || undefined, lastName: nachname || kurz(name) };
  }
  if (tel) payload.phoneNumbers = { [telefonFeld(tel)]: [tel] };
  // Lexoffice verlangt bei per contactId referenzierten Kontakten genau EINE Rechnungsadresse.
  if (adr) payload.addresses = { billing: [adr] };
  if (notiz) payload.note = notiz.slice(0, 1000);

  const ergebnis = await lexofficeRequest('/contacts', 'POST', payload);
  console.log('Neuer Kunde angelegt:', ergebnis.id, istFirma ? '(Firma mit Ansprechpartner)' : '(Privatperson)', tel ? 'mit Telefon' : 'ohne Telefon', adr ? 'mit Adresse' : 'OHNE Adresse');
  return { contactId: ergebnis.id, hatAdresse: !!adr };
}

async function legeAngebotAn({ contactId, kundenName, hatAdresse, lineItems }) {
  const heute = new Date();
  const ablauf = new Date(heute);
  ablauf.setDate(ablauf.getDate() + 30); // 30 Tage gültig (expirationDate ist PFLICHT)

  // Fallback: Kontakt ohne Adresse NICHT per contactId referenzieren,
  // sondern One-time-Adresse (name + countryCode sind beide Pflicht).
  const address = hatAdresse
    ? { contactId }
    : { name: kundenName, countryCode: 'DE' };

  const payload = {
    voucherDate: heute.toISOString(),
    expirationDate: ablauf.toISOString(),
    address,
    lineItems,                          // darf nicht leer sein
    totalPrice: { currency: 'EUR' },
    taxConditions: { taxType: 'net' },
    introduction: 'Vielen Dank für Ihre Anfrage über unser Online-Formular.',
    remark: 'Unverbindliche Angebotsanfrage – Positionen bitte noch bepreisen.'
  };

  return await lexofficeRequest('/quotations', 'POST', payload);
}

/* ------------------------------------------------------------------ *
 * Leistungen als Lexoffice-ARTIKEL (Dienstleistung) mit Preis 0 €.
 * Gleiche Artikelnummern wie beim Kalkulator (KALK-...), damit überall
 * dieselben Artikel genutzt werden. Fehlt ein Artikel, wird er angelegt.
 * Optional feste IDs per Umgebungsvariable, z. B. ARTIKEL_WINTER=<ID>.
 * ------------------------------------------------------------------ */
const ARTIKEL = [
  { key: 'hausverwaltung', nr: 'KALK-HAUSVERWALTUNG', titel: 'Hausverwaltung – Betreuung mehrerer Objekte', einheit: 'Monat', test: /hausverwaltung/i },
  { key: 'hausmeister',    nr: 'KALK-HAUSMEISTER',    titel: 'Hausmeisterservice',                          einheit: 'Monat', test: /hausmeister/i },
  { key: 'dachrinne',      nr: 'KALK-DACHRINNE',      titel: 'Dachrinnenreinigung (Dachrinnensauger mit Kamera)', einheit: 'Stück', test: /dachrinne/i },
  { key: 'tiefgarage',     nr: 'KALK-TIEFGARAGE',     titel: 'Tiefgaragenreinigung (Nassreinigung)',        einheit: 'Stück', test: /tiefgarage/i },
  { key: 'winter',         nr: 'KALK-WINTER',         titel: 'Winterdienst',                                einheit: 'Monat', test: /winter/i },
  { key: 'spuelwagen',     nr: 'KALK-SPUELWAGEN',     titel: 'Spülwagenvermietung',                         einheit: 'Stück', test: /sp(ü|ue)lwagen/i },
  { key: 'unterhalt',      nr: 'KALK-UNTERHALT',      titel: 'Unterhaltsreinigung (Büro & Kita)',           einheit: 'Monat', test: /unterhalt/i },
  { key: 'teppich',        nr: 'KALK-TEPPICH',        titel: 'Teppichreinigung (Treppenhaus, Büro, Wohnung)', einheit: 'Stück', test: /teppich/i },
  { key: 'leerstand',      nr: 'KALK-LEERSTAND',      titel: 'Leerstands- und Urlaubsbetreuung',            einheit: 'Monat', test: /leerstand|urlaub/i }
];
const artikelCache = {};
let artikelGeladen = false;

async function ladeArtikelListe() {
  if (artikelGeladen) return;
  for (let seite = 0; seite < 10; seite++) {
    const r = await lexofficeRequest('/articles?type=SERVICE&size=250&page=' + seite, 'GET');
    const liste = (r && Array.isArray(r.content)) ? r.content : [];
    for (const art of liste) {
      const a = ARTIKEL.find(x => x.nr === art.articleNumber);
      if (a) artikelCache[a.key] = art.id;
    }
    if (!r || r.last !== false || liste.length === 0) break;
  }
  artikelGeladen = true;
}

async function artikelFuer(a) {
  const envId = process.env['ARTIKEL_' + a.key.toUpperCase()];
  if (envId) return envId;
  try {
    await ladeArtikelListe();
    if (artikelCache[a.key]) return artikelCache[a.key];
    const neu = await lexofficeRequest('/articles', 'POST', {
      title: a.titel, type: 'SERVICE', articleNumber: a.nr, unitName: a.einheit,
      price: { netPrice: 0, leadingPrice: 'NET', taxRate: 19 }
    });
    if (neu && neu.id) artikelCache[a.key] = neu.id;
    return artikelCache[a.key] || null;
  } catch (e) {
    console.warn('Artikel ' + a.nr + ' nicht verfügbar, nutze Position ohne Artikel:', e.status || e.message, e.details ? JSON.stringify(e.details) : '');
    return null;
  }
}

async function baueLineItems({ leistungen, name, telefon, email, groesse, ort, termin, nachricht, dateien }) {
  const items = [];

  // 1) Jede angefragte Leistung als Artikel mit Preis 0 € (wird nach Besichtigung bepreist)
  for (const leistung of leistungen) {
    const text = String(leistung && (leistung.name || leistung.id || leistung) || '').trim();
    if (!text) continue;
    const a = ARTIKEL.find(x => x.test.test(text));
    const basis = {
      name: (a ? a.titel : text).slice(0, 250), quantity: 1, unitName: a ? a.einheit : 'Stück',
      unitPrice: { currency: 'EUR', netAmount: 0, taxRatePercentage: 19 }
    };
    const id = a ? await artikelFuer(a) : null;
    items.push(id ? Object.assign({ id, type: 'service' }, basis) : Object.assign({ type: 'custom' }, basis));
  }

  // 2) Angaben aus dem Formular weiterhin als Info-Text
  const zeilen = [];
  zeilen.push('Ansprechpartner: ' + name);
  if (telefon)  zeilen.push('Telefon: ' + telefon);
  if (email)    zeilen.push('E-Mail: ' + email);
  if (groesse)  zeilen.push('Größen / Umfang: ' + groesse);
  if (ort)      zeilen.push('Ort: ' + ort);
  if (termin)   zeilen.push('Wunschtermin: ' + termin);
  if (nachricht) zeilen.push('Nachricht: ' + nachricht);
  if (dateien && dateien.length) zeilen.push('Angehängte Dateien: ' + dateien.join(', '));
  items.push({ type: 'text', name: 'Angaben aus dem Formular', description: zeilen.join('\n') });

  return items;
}

// Kundeneingaben für HTML-Mails entschärfen
const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// "0170 1234567" → "+491701234567" (leer, wenn keine brauchbare Nummer)
function telInternational(tel) {
  let n = String(tel || '').replace(/\(0\)/g, '').replace(/[^0-9+]/g, '');
  if (n.startsWith('00')) n = '+' + n.slice(2);
  else if (n.startsWith('0')) n = '+49' + n.slice(1);
  else if (!n.startsWith('+')) n = n.startsWith('49') ? '+' + n : '';
  return /^\+\d{7,15}$/.test(n) ? n : '';
}

function anhangText(dateien) {
  const pdf = dateien.filter(d => /\.pdf$/i.test(d)).length;
  const bilder = dateien.length - pdf;
  const teile = [];
  if (bilder) teile.push(bilder + (bilder === 1 ? ' Bild' : ' Bilder'));
  if (pdf) teile.push(pdf + (pdf === 1 ? ' PDF' : ' PDFs'));
  return teile.length ? teile.join(' und ') + ' im Anhang' : '';
}

function baueBetreff(leistungen, name) {
  const mehr = leistungen.length - 1;
  const was = leistungen.length ? leistungen[0] + (mehr > 0 ? ` und ${mehr} weitere` : '') : 'Angebot';
  return `Anfrage: ${was} (${name})`;
}

function baueEmail(daten, adresse) {
  const { leistungen, name, firma, email, telefon, groesse, ort, termin, nachricht, dateien } = daten;
  const adrText = [adresse.strasse, [adresse.plz, adresse.ort].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const anhang = anhangText(dateien || []);
  const tel = telInternational(telefon);
  const istMobil = /^\+491[5-7]/.test(tel) || (tel && !tel.startsWith('+49'));
  const schrift = "font-family:Inter,'Segoe UI',Arial,Helvetica,sans-serif;";
  const mailto = 'mailto:' + encodeURIComponent(email).replace(/%40/g, '@') + '?subject=' + encodeURIComponent('Ihre Anfrage bei Fruhnert Hausmeisterservice');

  const link = (href, inhalt) => `<a href="${esc(href)}" style="color:#9ad6ff;text-decoration:underline">${inhalt}</a>`;
  const zeile = (label, inhalt) => inhalt
    ? `<tr><td class="fh-l" width="122" valign="top" style="${schrift}padding:13px 8px 13px 32px;border-bottom:1px solid #174257;color:#6fd3cb;font-size:15px;line-height:22px;font-weight:600">${label}</td><td class="fh-r" valign="top" style="${schrift}padding:13px 32px 13px 8px;border-bottom:1px solid #174257;color:#f2f8fb;font-size:15px;line-height:22px;word-break:break-word">${inhalt}</td></tr>`
    : '';
  const wert = (v) => esc(v).replace(/\r?\n/g, '<br>');
  const knopf = (href, text, gefuellt) =>
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="display:inline-table;margin:0 8px 12px 0"><tr><td bgcolor="${gefuellt ? '#19b3a8' : '#062a3d'}" style="border:1px solid ${gefuellt ? '#19b3a8' : '#2a9fae'};border-radius:6px"><a href="${esc(href)}" style="${schrift}display:inline-block;padding:12px 18px;font-size:15px;line-height:20px;font-weight:600;text-decoration:none;color:${gefuellt ? '#04202e' : '#d9f4f2'}">${text}</a></td></tr></table>`;

  const knoepfe = [
    tel ? knopf('tel:' + tel, 'Anrufen', true) : '',
    istMobil ? knopf('https://wa.me/' + tel.slice(1), 'WhatsApp', false) : '',
    knopf(mailto, 'Per E-Mail antworten', !tel)
  ].join('');

  const html = `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>@media only screen and (max-width:520px){.fh-l{padding-left:16px!important;width:104px!important}.fh-r{padding-right:16px!important}.fh-logo{padding:20px 12px 20px 16px!important}.fh-logo img{width:138px!important}.fh-t{padding:20px 12px 20px 14px!important;font-size:21px!important;line-height:25px!important}.fh-f{padding:22px 16px 20px!important}}</style></head>
<body style="margin:0;padding:12px 6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#062a3d" style="max-width:660px;background:#062a3d;border:1px solid #2a9fae;border-radius:12px;border-collapse:separate;overflow:hidden;text-align:left">
<tr><td>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td class="fh-logo" style="padding:30px 26px 30px 32px"><img src="cid:fruhnert-logo" width="230" alt="Fruhnert Hausmeisterservice" style="display:block;border:0;height:auto;color:#ffffff"></td>
    <td class="fh-t" style="${schrift}padding:30px 24px 30px 26px;border-left:1px solid #2a9fae;color:#ffffff;font-size:29px;line-height:34px;font-weight:700">Neue Anfrage</td>
  </tr></table>
</td></tr>
<tr><td height="4" bgcolor="#19b3a8" style="height:4px;line-height:4px;font-size:0;background:#19b3a8;background-image:linear-gradient(90deg,#1f8fd0,#19b3a8)">&nbsp;</td></tr>
<tr><td>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    ${zeile('Leistungen', wert(leistungen.join(', ')))}
    ${zeile('Name', wert(name))}
    ${zeile('Firma', wert(firma))}
    ${zeile('Telefon', tel ? link('tel:' + tel, wert(telefon)) : wert(telefon))}
    ${zeile('E-Mail', link(mailto, wert(email)))}
    ${zeile('Adresse', wert(adrText))}
    ${zeile('Größe', wert(groesse))}
    ${zeile('Einsatzort', wert(ort))}
    ${zeile('Wunschtermin', wert(termin))}
    ${zeile('Nachricht', wert(nachricht))}
    ${zeile('Fotos', wert(anhang))}
  </table>
</td></tr>
<tr><td class="fh-f" style="padding:26px 32px 26px">
  ${knoepfe}
  <p style="${schrift}margin:10px 0 0;color:#9db8c5;font-size:13px;line-height:20px">Über das Angebotsformular auf www.hausmeister-fruhnert.de. Antworten Sie direkt auf diese Mail, um dem Kunden zu schreiben.</p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;

  const text =
    `Neue Anfrage\n\n` +
    `Leistungen: ${leistungen.join(', ')}\n` +
    `Name: ${name}\n` +
    (firma ? `Firma: ${firma}\n` : '') +
    `Telefon: ${telefon}\n` +
    `E-Mail: ${email}\n` +
    (adrText ? `Adresse: ${adrText}\n` : '') +
    (groesse ? `Größe: ${groesse}\n` : '') +
    (ort ? `Einsatzort: ${ort}\n` : '') +
    (termin ? `Wunschtermin: ${termin}\n` : '') +
    (nachricht ? `Nachricht: ${nachricht}\n` : '') +
    (anhang ? `Fotos: ${anhang}\n` : '');

  return { html, text };
}

// Logo für den Mail-Kopf (weiße Schrift, wird in die Mail eingebettet)
const MAIL_LOGO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAcwAAAB3CAMAAAC5f4C2AAABgFBMVEUAAAD+/v7///8QdbYZh8cIa6z///////////////////////9Ml8fV5/K01ekmi8huqdCIudkwlM5ys9oMfcExhLtRpNQAVaqQxeQBY6kAXaOpzOPE3OwCZ6sUc7EAAP8ke7cAf38Gaavh7fUJa6wEfbyZwtwZdrMqe7IXgL4A//95u+EAf/9CjsERcbGDvuExh7hEjL0Nbq6ixt0OcLBhnccAqqoifLcAAH8Aqv9TnLoAP79Qi656qs8AVVUkkbZ/f39mmZn//wAAVp8AVf8ff58cjaozZpkzmZlVf6pVf9ROkr9VlNRcorlVqsZmZplmmbJ/n99/qqp/v/+Ar9CRttr/AAD/f///qv///6oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABONApcAAAAgHRSTlMA/QT///5R0WkusJL+/v7+/v7////+/wP/0Pb+/bJQAf8CkP5yB/40FP8B/wL+bv8U/lj9i/0DJgIDCgQOBwMHAgUB/wMICQUFBgb+DAsJBQoIBgT9BwECAwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE6HlPcAAB3tSURBVHhe7V0Hd+M4kgZJQZGkqGjJtmw5+7rb7jDdMzvhbsPlnNP//yP3qgqRCIqWfTuqfW+nLQYQ+FCFigBj69LJFd756eHL7fViPj8lms8X17cXP/yE1+4+rPuyI70iXZ1A4z98uV6ccp5lk6e8IsqfJlnG+eni+ssnuEVAfqS3Spcnl4z908X1/JRnT9WgLBKbinJQ9TN+Or9++B/G3iHuR3qTdAngPFzPefY0KmswmnQGgM5vH4A9L99kT371BHz26WLBs3xQZ0iXisET54uLn45wvkk6Yezxes4nayBJVFRLPr/9xODJI70lQig5z8/qi2RRljOisizqHPtdn/MjnG+Mrj6wx1vO83MTyuJslPcbmUX9fHRmIVrmfP78t+zu3Rvr0a+XvmfsYm5BWZxVwz8hGMV/JHGe9SsT0HLC5xdHWftG6PIDe1zwiSFgZ1NgyEaj0aghKYjzzJTH90t+/ch+Puq1r08fGLvg2X8oAXte9QnIEJRInE8qLW8rZE7yGx3p9eh7UHwmarEs84ZAEsheMGvEs1wZo+WSf308qrWvTD+yhzmvJFuW+XhMTIk0joIJ7KlVpm988cjuXrk3v2q6PAERK1fLYmoiuZIzSdpOpbC95/ziyJuvR++u2DOfSDRGjTqWcTErFs9sIPj6fHlE8/Xo8h37yv9eQFEOHSgDuqyzdqoVd8Kfwcw50uHp8t3vvqrlcmQslYr8homLJpfMmfOvR9f7a9Dl5e8WEsvCw5Zx08Qmngv+BjT/4jV68yunE3YtsSz7Pr5cZZqYxJfCuPnGv7Kff+Uje3i60ljOAlCuK2ZRrc2EzZnz56OFcmC6Y8+SLz+GsNwEzIzzexK1Ob9Y6QtKo4RDEbjDGSbjvsg1cUnf7A63c0394IEmfLOXnOYtqr0/PjiCzGfAvhTrnFf1WenOi6hBkxe1UFLf2L4svXSL6W59OmEPfEKMFMFyHTPTWjhJqb3J+B2LhcRS1mxHqMNS+J97R7PZgW6bXTfua8JTBqUsVc3AK90f7Ls7ssEmSQb1Q9NFs/ZmZvzgI/o0X7ebzU4Hvlr3SbcbI/pGpHcf7uYZ+Qo+NkLKzybarHQgkKQ954vfxnKDUtaNJBglPQSz47+l1evYXW+q+xAxTSlL1aW2ANP+wb5bfVMX35Oynry7jmb0zT5qCTD93W51mwg1UcrascGRpL/9hC04+fCCug/RCt9szT7JOCctaMCvY469XcBMkqTbNLseA7NlweFgYIOpsHPAbNXkYMr0m+U0UU1tDiZQW4mV9cBsqW+HBZN862VQ99kGTCDi97gStCOYSdIzur4WZyJvbQ0mygqb5xV2ewIzaUn23xDMK7VgFiuw3JAzOc/4kmbmcv54FVw2dwZTyC0USocAsyZoX4AzgTlpxmwIJghZMvGH+waTS19QGRO0u4OpJN+BwLQF7cuAKdDcDEwtZEcx5WdzBQjFbCZU2m/8gf1ZwGLYA5hS8h0ITLGOKh1l/2IWSOjc6yhAcs189zgnq6RcheXmYhYJuf4mm/9NKI1kH2AKyXcoMC1B+0KcmXTR8FoLTKHNnrBbocmuFLJbgklTZRB2HRhgdpsukZ2pTZO2uKXdM1XGFppmBwMzMTTaKJg9T4/A9IBvVaZJS97Us6wVUIJS1rHeoLRj+8UoJH7z7lG4flYK2fFG7jxw6FmCdjJ/DOTrGb3qBSWxBrOj7kl115RQOogCBAaR1mijYLYDPbLA7OqbOgacyJo1MswrhyBWgnIwKmSzLBOh6jVDmpRCIgntkzN+GzA2TTB9jkjyv6gp2TGcpIYrAe2Fw3Gm1Dbx4yJrZjvQIxtM07erDNwkIeeCRRpMx597eSkZMw9rslkjH5SFSeUgX+0/0GCS1zfImhZn+h2fFpjaO2JiJ1aYQ3GmEAWrwQy6cs3VxWDz1HA4eHxNtuPDIsWYs6D2M26MfEVgRbUKTg0m8f4Zf/aHT7YGEyat6hz6yA7ImTB7REAnypkbgmlpPPWHzZYcF/El+yTYJqj9jIcI5TmUCt0PiO7LGxDM/TicBpiSNf/du2puD6alCB8aTDXUewYz1WtHzdUUB/NKqrJBxhxPsVjPKBhCjJaYvh6XtQaY5KMNKbQ7galXGNJ6DydmlaDdM5hGQGAjMC//W9iYIcZELN/LnEtD++HozY2iaYJJrJktvHL2/y2YZA69ETA/sAdy0ARV2WGSJDoV2o5WAkAxSWuCSQptdfroC2zGtVmhY5imiVaSTH/DTmLW1TnDITBNxDkba7OktvgVILatmD1h1xTGnIbUn3PrmpuCV0aWTQtMjMqc81tfPtDGdqYC01L9dgLTNdrCIbCuLdpXcWaIQmAaLp+NFKB/naP8C0VLxhVEOHW02uZMdLtOw2haYGZknSxSjwpk9qpTpxhn7s806TntauPdiWd2TRU6xTkUDoF53hzlzG1NE3Cxo5R9H2LMwsbZBhOjlRHWtMDk36Gc5T94Vs2ob1ZKsoDTQHv0dnIaxMgF0/gYSoPYzNEujApzDsecBoHIac00UVJ2GAAzr+HsgFnFVk0bTBQBfjm7KZgv4M7bDEwjhQTGdA9g6i5F3XkxOzOdP0Wl7KgW4qytmRx86BUPCVobzAxM02Ti02c3BFM42tvt7v4c7ZuBySxfxR7AFI72dtt1tFsUA/OH0xH0YtbwWybjM5Cy/UYDijTHRnGm6XW9XxNMCs1U3KPPbgimn0jqbGtnbgpmXdBulDbiilk/CctnPTHLvpAxH9RlS0wK6k8/lg6dVTlgWiZnQQ3I5kzSZ+99gbB9gCnM60OBaaqcIGhfBMxaemHNCKq7865RxyyCrjwAczgLbc9VDJanZxENqAYmZgMVmcc42QOYMo/jYGCm2g6F0OZLgOnLzzVUrdrlPyxwySwDUrbROE/K9ygBCoczCeFqAzDJbzBZuHGwKJhSlwzkzRJ1ZXreocC0wjjdDbVZlaoVTRf2YBlbMz+douh7HwETwa6G9pIJPJdNppQTG7ZNapxJi2Y+/0/HiDZD7r06ybUwBqaZZbqdb7brtKvTGDymSS1y2mRq0XNSLd0e9YT4jM7hlitj42JW+PKCS+YY4CqmOtBp1R5w/hkiW2uDSTPH59Hb0ANUp25HZ/Nvy5lGer+kiAeIQsYGY2lz1wFzrUwDh+q1FYIiYlboPyErs9G/sVPc66oOVkgX6ypAZGl+58nS29A364BpVWZsx5kb+WYFq6a6ukHbSC6YnkwDxzfrkJcvo2L2Fh2zMf0HnHlG7YmLZhVhzbqYRQ3onH9xFs0NoyZNcr3pATRWl2050wkhG34Bv5i1zaCwmF0vOE1d0kmVrlXi5DTU1lShzAbcP+iYlZtUjE0z04DpdBCOg9XBRLeBT53dEEzhAdIsaPTcBLNpp0OZ0YjdyhNkkofpCJLkEbOhCkDL0U7knaDr2ZkLTIIMKrNFkkwF5S49PT19nnye5GHWrINJySPZtRM42RRMIbi0Lqhnf92atwZCT/w9gWmm6wjaEkzqkj1BfQXAYdOEnHkh/w+EMtejiX/ZdMBE9bfv2iabgun4enS1gBmmr9UQmCMv6zNthrKhX6EAkXLp6NhbginqSrwTdD3OJJUkZJlAjsF6FMg3cMDEwEnf9c5uBaal2RusaeS2WcuV6bNpyQSBHcH0CNrdwDQnh69+OsKZcTMTQiZ5nifJzC9rJ4MkGeV5lSTD9TgT1lcwNB3xsS2YBluonlvrGDjaqLbaEmE6QWBnMB1Bu5Y2K2O0tWQGe4LW839W2JkE5ijgM8gh8gwqqCyMV552YrnTHGDknzcG80/rXoPtwLRwUz23JV9bl5Sb5TfSEbEzmK6g3Ykz7ddhjb9NKzkzBuY4mwCYaJ1A6AQzukSYBIT0sJEhpF6qi1maO/n8l32BaeQkasPMXHegZhXi+mnaND1nOg9rV85063rW48x6rYlKgjYFi5EZvYbTYDVnmmBWU9rRu18tOVonAOMY/38zMP+F1VJHtuRMf88dpaTVsuKeiarg2rpy2hxly+MuS2RNBkpaLpEr2ZcDZHoiNouabATmLEkwh71/g04fE8xAil6IM+nwMEtHU3zjWyjqeqPyjvh77rP+LJJt7AXM+uRZqwxe1JC4a2Zggu7OmcMkeW9wZpEkZ1kjA7GaTGDvCcGZVbKuaUKR8Hxva6Yt41TFVJ1X6mRWFewuZuuCdi0wnd1GNK9bE9QJnMTWzG8x06RxnhQGmFVSkDg9S+41Z2bZedDV7nDmfrVZ2rVLQ6V6njLDXHOIBlKohvsA045+rAVmhDNrJlRNB4o5DdDODCaNjJJkBFk+QgGCCoX+qJ9l6CMQnJmNwllADpi4K9De7EzCw3JnapSMsjibVOQTvdb7AdOcUruDuWUVWNwD1ADJWqFpIn3tmY5FCzCrJDlfL6GLi4CmJzq9rQJkV4FZTj3W9G/E0wYMBe0LTMshvBaYETEbZ80IZ67wzaJD79wCs1QylcCEqEuwQsHvzov7Zj3qeFgBqkcu9P5qkDDXduBsQRDbLG3YcoeuVt13buhczt5fXgpqs+EJ6qwMG0VNGo0GVfMZnFkHM0mKcLWJAyYG3LJbJw06ZT2pvocCRinrKA3fjPWBtqMumA+D6t80Nz1o9cxNzMSaqZ71qBrqm2Qadls25KjcxlfIzDv9VRHTpNaEkhhN9YyxKqz45FXxzEaj//HGzIN2OXO0bq0JZJrAzChfcItLe9ssMsw7uPkh7Zj4GjtgbkNmP0LxM4cuKC0nmGkA24uAgaLXTIszIZ09mDRr7WlAhAG3e/6wcvfZjSi8nWd9h7vdNv6M037fvTaCBj2QsRDMAUIqVOnQeJwNZ9LbwyFnJJwy4gMTDSHIATrgIWHOpr5/tPTLquw88MiWqnZoiMsjn0jTJGxhEtXWTGlm/tsf7Xi+Li36uIwFUy0BzFFCG5GMp8lN1e/3qyLJQbiiBRpZMR0wKdFgeX086eRlSCQBRbYLRvsESzSxIJ6IwBzE66YdMFH/CZTbvjpR3PNN0Laf8oU0oOiiCcmzgjUpi71QjBkuM/GJWXQ3DfgDnOlYp3oHDj20bwVItJy3pJUp7WhsysrqcSMfjUY5xjNRaK6/dQzEsoVn9h8Pqf+sTe2uzoqv0bacsh2lrNnVeyFvQJdsLhbNmKCFg9rEDtFqiUTXXHzFdMQs8vXSU2rCWNrrdrUlnrJOt9v1lVq8EFFWXCj6dlDa/lPuhNtgxX6WIGhL2j1G7B2DpzLG9qYgTdbSZymt07dDBTkctY+MOnRQMMEv7zjpiNIOnWdwGCLHICWcbUZq55jgnga0yz7EIYupkQKUA5etYkzbNCEpC1ams+ssgWmE9A4PJsweryeR8hbCWen7pl3aU3Xwq+QsKKJw9nSWZZOKyr8EmJPyxtoj0aCJaWnKgr7fuNrPKjDXU4e8qYnmJjPOWqh+gLNDzBoH61QRB0x/Q5GWVj1hUu1TfI8GhgM2Do7vAyQ58z3eBmWa9I+qkGDK8/g8NDAELd4GUvbHDcGkT9cdMPQR+5/mXXhFu2PlO3TTwnMrf8GHhVi1LlHSGBT/SKnr+xwHSdPOqTeuv03kgOo3Y1qoodHWG1Nd9OF5xX6g6vTwnpZCzDb6BCcZJ1XGbySY/SQpYZPEJDkfzJKkHJwlyRnsloj2qOJNtIG+eX15Mc40hi6yjnjvonxZjEHLQdCIyHF0rEtxrz4lBsJkuixPTxlzZqjJ5jyNDYhJ5z4R6RICp8FTiLs/KXrHFnRWRWxLb7npSD46K8/LGW5mkCnOzAoqLyqSEe/DqthPkqdTfjqRqULayX6Tec+qiYCZMtahOBFVqKao+NISBkp8F0NE4q6k1SKlPmVt1I4hAoZacdputfBsIhqUlLEmZOy1enS8jaE+w73yEryr14Vcs5ZoSL1KGjKipU6vhQFn/bTRFFykU4SoA6ipQ/s9/LcqoyYVHn4TcTTxNtl3+nIYjkS1bxFs64RFAxHWHIMCBJEV0oBAS80QTBExgY0P+o1+kQwgxDICgQosWSXJUq+ZmDES8hgE10zATskD6DUlB8gAI1yDIUyNu2hb8y5UxovgdE8X28gqFWNfPJoMIEvpSWMPdABHB7jre2aK2iNoCTPrMXtAPy0mnPFpUBMsOtDEZBdRPS8kB/amw7TClRrZEm0hfHSWjLey+icyNQOsOR6P+9NBoS7LbS2hPK8QChHuL0NgNsBvK8CEmIoCk9h/MvdttiY50yhKlaaJSGhutXBM1fZJDpiIuLgLy6hhiFX6pk6AxlIimWRDL4WfFJgCDfEmwEPnTuN7KeOIENbThm4Cfje+A+ee6gDeAeVrNBvxzy49IMPZwL/iU2jemhvQi+3HREdV+3XWvKXiLA9rjhv96UAcaSrEsPQaCHSKQZ5x2vkJwcz6Q8zFBM48S0q9ZCL3e7eNocQqNE00iT7S4LVgDLBjcvukGpg4mdVdCBgOL1Sw0rC1mqKQlUYYrvY6aYpXkQEFZ1IuFag7WMoL+HVQAUJbUzQEe6Pj5yA2BGS72QExCg/BZfU0jn5XNoVJnpSq0mp3INce/qCiesWRQnsW6fq9TtrBxnAmw7+gfazKrZ9Ixtgle+RY2Oey5nCE+z0nyc2NqjdRYCodtrifgXNXcCa4+hBM2FvkXoFJh2FM5r8PbASNs9I48AGGACc+rUUyyQl/ajliVggoUDXaCSVawBDT7MAlD5dKGCWsmCejEolEmxazNJJiAzVaurQChFALex5uxGmg3y/xEJMDn6bbkGD8sQMwFD25eIuVQjgL5KegVIU302fKL6+171q/YJ0g99W2nBV7iaA9CbXuZIkqMMskmfXlme9J1Wg0EuDMfCrBzDAFU8hZbCDEmFbKmSZR3NMB9hDzFPkqACatnSkdPokDQQ8KdwDwBHkmkDGVTBdGpFwzpUgAZsXxNkwT5cvAlwE2ctqIT3Sepmkmlg8U/QJMVJZwO0wlZ1E4SYkPHVUIUmMggeFm2VbPy5qXj4JxzNgJBUjOB5+hYA+tF7oqw87AmDOQtWdnwL0goz8WQzBT8iw7KzPMEVGWCbHxcv53rsNAi9k6CQVDkrTdfWDCwNJcJ4sCBw6rgwTPkX0AP0oNRL62RyMswSSBLd9kiT+CRh1tCNMAGIlaoilUfxpZSZk1iAhxulEgIWaYEvSqo8jJ0ubtSJGuFiNoy93F4gN7piVNbjrbb/Rn8OdgQmV7OYJJQU8R28KNLWZQITYd96eF8sMPKSNanOdGRQxcbIEYPnFILDZmFpvUC3CQOk1xuFCIM0mb7ImCLwWmGmCteAKYKPpIprdBN5JaBxZz0mLbFgxurmUCuKbchlF8Ir6ATB6RvdyTTwtlh55o49ohwZTmreBd/V8NphTAmhB4s33PliRXv52Tskk6UJ8SLEcU6VJgJsUQrEk0TpaYM4BgjhqQsneOqQgN4EySrWCZ3Eghi/6CIlv4AplRBQiGAw1CQQEwtcJOx9xKfgmAaSqJOAvATJUqhtzDRNuFyp1n2ilEQt1VYNae9hTJw+eZARrNkcI7rcE0ZgmtIMZ2BoI8sQg4PpOOQgVR2sfyd3nKhQTzBngVShOAqpskGRTJR1G7OZ4h245KFLMVz+7vs4zfJ+cKVqCcP3jcsiaYrmliFI20SB3wr5lg9MsOgv4jhN+aYAK7aDtTm6yowViO73pWdQ1MNOnld6Ad6Ox4UAeTuLlnfoCcPCaYYsp7V6IawUE1qKIUgCUscCogojizAXvo3ZQzcaRJxW80mORTAAUIxSxps2VyRlKWuP674NlR2jTRjlKlh8DwtXqY9hoBE11AMuMZtQgaCbVm6oVU6BzybDgkbZrQiqtOV0PT0uZMU+fGE+esMbeftiS6asriTFEsk6a0oJqTBzUc6bJSnGkdfKcz+DVdXj0KQVuiiZFUmVodpZgdNqZ0XirQ+ROsg4ozp7h0gp2JnEl2ZiHd7KhK3WTzv7oKZViGPUAYMyaMLQVI+GKVXi+d42jTA3QxMIkLTTI8QPJNWKqiTFBRc4D6aO3JujREJlJPW35dzV9WIB4/R+ro9pppFcJLJl5BV+yCklqT2XiWJKOxpbaiAgROg+nsvCjgGDBSaiSYwJQfh7CRRT9PksFyCuVGwnMAvgMpZEOnZ0bAFPp/3TSRe9fBgEtnGKEg45IxMIU+LC0Gm3/l+kSmr+IUUmzxcxTRkzVpSDyE7AeKlWkFiQdszqQ39JRuqsHUIVZwErThE4Q5Yny5j0DQovc0gbiHYVAanIm+WfDnkW/WFrM+utfH2g74c+Q0+DBnkn2F4wNcCLY06ptobJEmA0tkuwfrm4Qcpn0ETKVA4qh3u21TzDZ7XTRFlaRWgytxBW7Fxrs9zBrSYKbwtLwsfHMAv7IMuz1oygGzCSuJMKUMMGk+kD0KfVbeDtV+YLPEy5O/lMdOC1eQYVAqzjSdBhrMBtZDB9AUZ8xzb+aPpLiYJYmIwKFjBNMqwBNGflLoLv0XSLqOomBqcxAHW1roIJ7pedkg+ovQ46bZUDplpFQwwYQx108jrspuxR5Ip4GRbqTqCmUoSLrz8NuoYbSjpU+ZGsA++KKajLEr9siX5LwjX48LJtqZpqNdmCawx8GIqDLoW5kksBcbWiXzu/BR8DExS66vZgdtNAEmaYhdsFhwwgrx12o3m23yra1QgET9Xa9t3G86DdAIxQYxzEFKGGbM0bTptsVl6XQTeopQXs2nhfToiqbohbXcMVkOKCM6yjcrtT/sFYp36rtqP5glBbEw8qCSr8cAEz1AAKXYC5FcdEXyHnPaQf0Bb57ekF/sErRMEuGkX66oFQpypnX2DjpTJHSELUx2HZogApMgrgBZETNxv7IzTSNUqD3iJ6XaSqITTUyngbvXkPOTB0zy2ssN17SmZ9mVQiF3Ps9PoAQJ7zmc/WWAOQIfLGzSpTZDfHr6DPoOlE0jmMoRaKRici47PVlVxBeLZ8oq97Y0TfT4tJV+xJgqrMXodBxM9LVLk1Hcr+1MZbGqSktxM1mdygwVXnhbm9XvxeAlRdBlU0Y808zqlMEWeb9hCqnG9Nucz/PTHXuWaFbjBm35gwpQlEaYIz0cDvtEEyoryrKl9MJ/5he+879sDb8DRpuxhlJECSVws9dDVaMDx26T7Zg22234I22iB4/Mu3avJ8tp8cxt4WFNwZAUQSbVCL4C7keHEf6p7mIduAIuOWH36vbIoMXL6lvgpUZSRyqexluFLWL/RH1Vj+ACKFu3PgW/jL7FeJvzeSHevJbYfcwGdMiXsCzCVDZgg6AIfebPK7GMkHYkaFLD5Py0djmtHn5rVK0XGBAZDXl/NeahnpGCwk05d9TJyCJT98bb13TCvko0ywIcOFjpNcstEavpKZ/cYygzhuaaWEpjXQ6A/lsZVcYtwlpxfzJz6CTk9qusFgxt0Hl7Lb/OfnXtTwtsxwqs/1LrqzZtjc7XPtNEeZWZKel7dg37GhLNAMwzFbT27gSdoVWa5RWosgVqtdVZksxEZm1yM9mNL4+0A52wZz4RKZVllkG2nZ1OYtRjou8AVKNxA7O84LyacZZB/a6MWp8v+QX7eYfvOdIu9D274JmwKM774H7H5J9hQafbaix5XkC4ElgTwITlFc+awqw8QWfZKj32SC9KP7ILPOACCSQmOgt8YJ5PhLtO7AMtwKTKeqCKzx920X2OtDPdsbuFYZBA3p1xGIZ5gjjFqaEajHahBc7MYHtopOIzXzwesXxlOmF/fY0le0IPAjk7tk7CMMuB/rySuT6nZVJivgnSfcafWSi14EgHoyvGLuY8J08tqLVAHz9+hPoRk8AbO6jgzKER/FwZh/kVn0HEXr472DcfKUh37O4rh4LpLanK+PNRxL4VOmHsYcEnmLSnCSova/DeYG2m/eNgyRcPRxH7dujyR/ZfF3MOLh5N5fvp0IiekAt2koObQNNgyecX7LjXz5uiD5fs8XnOlXYqqChng4oCKNNqdC/ORJV0g1D+M/vg2R3mSK9JJ4x9ep7zTPrmVlKZZ3xx8XsWyRA50qvRCWN/uFhwPql0Zl6IymrC+fUDO0L5ZumEMfbpdnHKJ/l96BxxqGTIl/x0cfGJsUt44khvlE5g+fvhdgGnTOdVfZEsyvsqX3I+X3x5BKY8rpVvnN6dQPbyPzzcXs9PIVQymYiY5mQJ4ZLT+fXtAxzvRfcd6a3T1R1mMP/vp4cvt9eLxXw+P53P54vF9e2Xh18wdPohln53pJen/wPB4fJykYVa3wAAAABJRU5ErkJggg==', 'base64');

/* ------------------------------------------------------------------ *
 * Haupt-Endpunkt: Anfrage entgegennehmen
 * ------------------------------------------------------------------ */
app.post('/api/anfrage', dateiUpload, async (req, res) => {
  try {
    const b = req.body || {};
    const name    = (b.name || '').trim();
    const firma   = (b.firma || '').trim();
    const email   = (b.email || '').trim();
    const telefon = (b.telefon || '').trim();
    const groesse = (b.groesse || '').trim();
    const ort     = (b.ort || '').trim();
    const termin  = (b.termin || '').trim();
    const nachricht = (b.nachricht || '').trim();

    let leistungen = [];
    try { leistungen = JSON.parse(b.leistungenJson || '[]'); } catch (e) { leistungen = []; }
    if (!Array.isArray(leistungen)) leistungen = [];
    leistungen = leistungen.map(l => (l && typeof l === 'object') ? String(l.name || l.id || '') : String(l)).filter(Boolean);

    if (!name || !email) {
      return res.status(400).json({ erfolg: false, fehler: 'Name und E-Mail sind erforderlich.' });
    }

    const files = req.files || [];
    const dateiNamen = files.map(f => f.originalname);
    if (req.abgelehnteDateien) console.warn('Dateien mit unzulässigem Typ übersprungen:', req.abgelehnteDateien.join(', '));
    const adresse = parseAdresse(b.strasse, b.plzOrt);
    const kundenName = firma || name;
    const daten = { leistungen, name, firma, email, telefon, groesse, ort, termin, nachricht, dateien: dateiNamen };

    // E-Mail und Lexoffice laufen UNABHÄNGIG und PARALLEL.
    // Jeder Teil fängt seine Fehler selbst ab – fällt einer aus,
    // läuft der andere trotzdem durch (nichts blockiert das andere).

    async function versendeEmail() {
      if (!mailer) { console.warn('Kein SMTP konfiguriert – E-Mail übersprungen.'); return false; }
      try {
        const { html, text } = baueEmail(daten, adresse);
        await mailer.sendMail({
          from: `"Fruhnert Webseite" <${ABSENDER_EMAIL}>`,
          to: EMPFAENGER_EMAIL,
          replyTo: email ? `"${name}" <${email}>` : undefined,
          subject: baueBetreff(leistungen, name),
          html, text,
          attachments: [
            { filename: 'fruhnert-logo.png', content: MAIL_LOGO, contentType: 'image/png', cid: 'fruhnert-logo', contentDisposition: 'inline' },
            ...files.map(f => ({ filename: f.originalname, content: f.buffer }))
          ]
        });
        return true;
      } catch (e) {
        console.error('E-Mail-Fehler:', e.message);
        return false;
      }
    }

    async function legeInLexofficeAn() {
      if (!LEXOFFICE_API_KEY) { console.warn('Kein LEXOFFICE_API_KEY – Lexoffice übersprungen.'); return { ok: false, id: null }; }
      try {
        const notiz = ['Anfrage über Website-Formular vom ' + new Date().toLocaleDateString('de-DE'),
          leistungen.length ? 'Leistungen: ' + leistungen.join(', ') : '',
          groesse ? 'Größen / Umfang: ' + groesse : '', ort ? 'Ort: ' + ort : '',
          termin ? 'Wunschtermin: ' + termin : '', nachricht ? 'Nachricht: ' + nachricht : ''].filter(Boolean).join('\n');
        const { contactId, hatAdresse } = await legeKontaktAn({ name, firma, email, telefon, adresse, notiz });
        const lineItems = await baueLineItems(daten);
        const angebot = await legeAngebotAn({ contactId, kundenName, hatAdresse, lineItems });
        return { ok: true, id: angebot.id };
      } catch (e) {
        console.error('Lexoffice-Fehler:', e.status || '', e.details || e.message);
        return { ok: false, id: null };
      }
    }

    // Promise.all wirft hier nie, weil beide Funktionen ihre Fehler selbst abfangen.
    const [emailOk, lex] = await Promise.all([versendeEmail(), legeInLexofficeAn()]);
    const lexOk = lex.ok;
    const angebotId = lex.id;

    if (!emailOk && !lexOk) {
      return res.status(502).json({ erfolg: false, fehler: 'Anfrage konnte weder per E-Mail noch in Lexoffice verarbeitet werden.' });
    }
    return res.json({ erfolg: true, emailOk, lexOk, angebotId });

  } catch (err) {
    console.error('Unerwarteter Fehler:', err.message);
    return res.status(500).json({ erfolg: false, fehler: 'Interner Serverfehler.' });
  }
});

// Health-Check (für Render / Uptime)
app.get('/', (req, res) => res.send('Angebotsformular-Server läuft.'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server läuft auf Port ' + PORT));
