const express = require('express');
const db = require('../db/db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const reports = require('../services/reports');

const router = express.Router();

// Wraps a handler so a thrown error (with .status from reports.httpError)
// comes back as JSON.
const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    if (!err.status) console.error('[reports]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
  }
};
const idOf = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw reports.httpError(400, 'Bad report id');
  return id;
};

// ---------- Images ----------

// GIFs are uploaded as they are, so they get more room than photos, which
// the commissioner's browser shrinks first.
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// Checks the file's magic bytes rather than trusting Content-Type.
function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length > 6 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) return 'image/gif';
  return null;
}

// GET /api/reports/images/:id - an image in a report. Images never change
// (a new upload is a new id), so they're cached for good.
router.get('/images/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT mime, data FROM report_images WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'No such image' });
  res.set('Content-Type', row.mime);
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(row.data);
});

// PUT /api/reports/admin/images?w=&h=  (raw image body)
// w/h are the image's size, so pages can hold its space while it loads.
router.put(
  '/admin/images',
  requireAdmin,
  express.raw({ type: IMAGE_TYPES, limit: MAX_IMAGE_BYTES }),
  (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: 'Send a JPEG, PNG, WebP or GIF image' });
    }
    const mime = sniff(buf);
    if (!mime) return res.status(400).json({ error: 'That file isn’t a supported image' });
    const dim = (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 && n < 20000 ? n : null;
    };
    const info = db
      .prepare('INSERT INTO report_images (mime, data, width, height) VALUES (?, ?, ?, ?)')
      .run(mime, buf, dim(req.query.w), dim(req.query.h));
    res.json({ ok: true, image_id: info.lastInsertRowid });
  }
);

// ---------- Commissioner ----------

// GET /api/reports/admin/all - every report, drafts first.
router.get('/admin/all', requireAdmin, handle(() => ({ reports: reports.listAll() })));

// POST /api/reports/admin - start a new draft, auto parts filled in.
router.post('/admin', requireAdmin, handle((req) => {
  const r = reports.createDraft(req.user.id);
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// GET /api/reports/admin/:id - one report, everything included.
router.get('/admin/:id', requireAdmin, handle((req) => {
  const r = reports.getRow(idOf(req));
  if (!r) throw reports.httpError(404, 'No such report');
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// PUT /api/reports/admin/:id  { title, subtitle, blocks } - the editor's autosave.
router.put('/admin/:id', requireAdmin, handle((req) => {
  const r = reports.update(idOf(req), req.body || {});
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// POST /api/reports/admin/:id/refresh  { block_id? }
// Brings the auto parts' numbers up to date (one block, or all).
router.post('/admin/:id/refresh', requireAdmin, handle((req) => {
  const { block_id: blockId } = req.body || {};
  const r = reports.refresh(idOf(req), typeof blockId === 'string' ? blockId : null);
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// POST /api/reports/admin/:id/period  { week } - cover another week.
router.post('/admin/:id/period', requireAdmin, handle((req) => {
  const id = idOf(req);
  if (!reports.getRow(id)) throw reports.httpError(404, 'No such report');
  const r = reports.setPeriod(id, Number((req.body || {}).week));
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// POST /api/reports/admin/:id/publish  { at? } - now, or at an ISO time.
router.post('/admin/:id/publish', requireAdmin, handle((req) => {
  const { at } = req.body || {};
  const r = at ? reports.schedule(idOf(req), at) : reports.publishNow(idOf(req));
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// POST /api/reports/admin/:id/unpublish - back to a draft (from scheduled
// or published). Publishing again doesn't push a second time.
router.post('/admin/:id/unpublish', requireAdmin, handle((req) => {
  const r = reports.unpublish(idOf(req));
  return { report: reports.present(r, { userId: req.user.id, admin: true }) };
}));

// DELETE /api/reports/admin/:id
router.delete('/admin/:id', requireAdmin, handle((req) => {
  reports.remove(idOf(req));
  return { ok: true };
}));

// ---------- Players ----------

// GET /api/reports - published reports, newest first.
router.get('/', requireAuth, handle((req) => ({ reports: reports.listPublished(req.user.id) })));

// GET /api/reports/:id - one published report.
router.get('/:id', requireAuth, handle((req) => {
  const r = reports.getRow(idOf(req));
  if (!r || r.status !== 'published') throw reports.httpError(404, 'That report isn’t available');
  return { report: reports.present(r, { userId: req.user.id }) };
}));

// POST /api/reports/:id/seen - the player closed its pop-up.
router.post('/:id/seen', requireAuth, handle((req) => {
  reports.markSeen(req.user.id, idOf(req));
  return { ok: true };
}));

// POST /api/reports/:id/react  { emoji } - adds that reaction, or takes it back.
router.post('/:id/react', requireAuth, handle((req) => ({
  reactions: reports.toggleReaction(idOf(req), req.user.id, (req.body || {}).emoji),
})));

// Oversized uploads come out of express.raw as a 413; answer in JSON so the
// client can show the message.
router.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That image is too large (6 MB max)' });
  }
  next(err);
});

module.exports = router;
