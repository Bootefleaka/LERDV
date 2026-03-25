/**
 * Sert l’app statique et transmet les réservations au webhook Make.com (HTTP POST JSON).
 * URL du webhook : variable d’environnement WEBHOOK_URL (sinon valeur par défaut ci-dessous).
 */
const http = require('http');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3847;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');

const DEFAULT_WEBHOOK =
  'https://hook.eu1.make.com/lss87k5260hi5nplfa1q56hqdh6snxay';

function getWebhookUrl() {
  const u = process.env.WEBHOOK_URL || DEFAULT_WEBHOOK;
  return String(u).trim();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 10e6) {
        reject(new Error('Payload trop volumineux'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function heureFinDebut(slot) {
  const parts = String(slot).split(':');
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1], 10) || 0;
  const endH = h + 2;
  return `${pad2(endH)}:${pad2(m)}`;
}

function buildWebhookPayload(body) {
  const id = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  const createdAt = new Date().toISOString();
  const slot = String(body.slot).slice(0, 10);

  const flat = {
    referenceId: id,
    creeLe: createdAt,
    service: body.service,
    description: body.description,
    dateRendezVous: body.dateISO,
    heureDebut: slot,
    heureFinPrevue: heureFinDebut(slot),
    fuseauHoraire: 'Europe/Paris',
    nomComplet: body.name,
    telephone: body.phone,
    email: body.email || null,
    adresseIntervention: body.address,
    typeFormulaire: 'reservation_nettoyage',
  };

  return {
    ...flat,
    rendezVous: {
      date: body.dateISO,
      heureDebut: slot,
      heureFinPrevue: heureFinDebut(slot),
      service: body.service,
      resumeClient: body.description,
      photoBase64: body.photoBase64 || null,
    },
    client: {
      nom: body.name,
      telephone: body.phone,
      email: body.email || null,
      adresse: body.address,
    },
  };
}

async function postToWebhook(url, payload) {
  const ctrl = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(30000)
    : undefined;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'nettoyage-booking/1.0',
    },
    body: JSON.stringify(payload),
    signal: ctrl,
  });

  if (!res.ok) {
    const snippet = (await res.text()).slice(0, 300);
    const err = new Error(`Webhook HTTP ${res.status}: ${snippet || res.statusText}`);
    err.status = res.status;
    throw err;
  }
}

async function serveStatic(req, res) {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC, path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, ''));
  if (!filePath.startsWith(PUBLIC)) {
    send(res, 403, 'Forbidden');
    return;
  }
  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      send(res, 403, 'Forbidden');
      return;
    }
    const ext = path.extname(filePath);
    const fileBody = await fs.readFile(filePath);
    send(res, 200, fileBody, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  } catch {
    send(res, 404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const u = req.url.split('?')[0];

  if (req.method === 'OPTIONS' && u.startsWith('/api')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && u === '/api/health') {
    send(res, 200, JSON.stringify({ ok: true, time: new Date().toISOString() }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    return;
  }

  if (req.method === 'POST' && u === '/api/bookings') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const body = await parseJsonBody(req);
      const required = ['service', 'description', 'dateISO', 'slot', 'name', 'phone', 'email', 'address'];
      for (const k of required) {
        if (body[k] == null || String(body[k]).trim() === '') {
          send(res, 400, JSON.stringify({ error: `Champ manquant : ${k}` }));
          return;
        }
      }

      const sanitized = {
        service: String(body.service).slice(0, 200),
        description: String(body.description).slice(0, 5000),
        dateISO: String(body.dateISO).slice(0, 40),
        slot: String(body.slot).slice(0, 10),
        name: String(body.name).slice(0, 200),
        phone: String(body.phone).slice(0, 40),
        email: String(body.email).slice(0, 200),
        photoBase64: body.photoBase64 ? String(body.photoBase64).slice(0, 9_000_000) : null,
        address: String(body.address).slice(0, 500),
      };

      const webhookUrl = getWebhookUrl();
      if (!webhookUrl.startsWith('https://')) {
        console.error('WEBHOOK_URL doit commencer par https://');
        send(res, 500, JSON.stringify({ error: 'Configuration serveur incorrecte (webhook).' }));
        return;
      }

      const payload = buildWebhookPayload(sanitized);

      try {
        await postToWebhook(webhookUrl, payload);
      } catch (err) {
        console.error('Webhook:', err.message || err);
        send(res, 502, JSON.stringify({
          error:
            'Impossible de transmettre votre demande pour le moment. Vérifiez votre connexion ou réessayez dans quelques minutes.',
        }));
        return;
      }

      send(res, 201, JSON.stringify({ ok: true, id: payload.referenceId }));
    } catch (e) {
      console.error(e);
      send(res, 400, JSON.stringify({ error: 'Requête invalide' }));
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    await serveStatic(req, res);
    return;
  }

  send(res, 405, 'Method Not Allowed');
});

if (!fsSync.existsSync(PUBLIC)) {
  console.error('Dossier public/ introuvable. Créez-le avec index.html.');
  process.exit(1);
}

server.listen(PORT, () => {
  console.log(`Réservation nettoyage → http://localhost:${PORT}`);
  console.log(`Webhook Make → ${getWebhookUrl().slice(0, 48)}…`);
});
