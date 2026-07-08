import express from 'express';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3001;
let query;
let usingPostgres = false;

function getPgConfig() {
	if (process.env.DATABASE_URL?.includes('://')) {
		return { connectionString: process.env.DATABASE_URL };
	}
	if (process.env.PGHOST && process.env.PGDATABASE && process.env.PGUSER) {
		return {
			host: process.env.PGHOST,
			port: parseInt(process.env.PGPORT || '5432'),
			database: process.env.PGDATABASE,
			user: process.env.PGUSER,
			password: process.env.PGPASSWORD,
		};
	}
	return null;
}

const pgConfig = getPgConfig();
if (pgConfig) {
	usingPostgres = true;
	const pg = (await import('pg')).default;
	const pool = new pg.Pool({ ...pgConfig, max: 5, ssl: { rejectUnauthorized: false } });
	query = (text, params) => pool.query(text, params);
	await query(`CREATE TABLE IF NOT EXISTS comments (
		id SERIAL PRIMARY KEY,
		post_id TEXT NOT NULL,
		author TEXT NOT NULL,
		body TEXT NOT NULL,
		parent_id INTEGER DEFAULT NULL,
		created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
	)`);
} else {
	const Database = (await import('better-sqlite3')).default;
	const { join, dirname } = await import('path');
	const { fileURLToPath } = await import('url');
	const __dirname = dirname(fileURLToPath(import.meta.url));
	const db = new Database(join(__dirname, 'comments.db'));
	db.pragma('journal_mode = WAL');
	db.exec(`CREATE TABLE IF NOT EXISTS comments (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		post_id TEXT NOT NULL,
		author TEXT NOT NULL,
		body TEXT NOT NULL,
		parent_id INTEGER DEFAULT NULL,
		created_at TEXT DEFAULT (datetime('now'))
	)`);
	query = (text, params) => {
		const isSelect = /^SELECT/i.test(text.trim());
		const isInsertReturning = /RETURNING/i.test(text);
		const sqliteText = text
			.replace(/\$(\d+)/g, '?')
			.replace(/ RETURNING \*$/, '');
		if (isSelect) {
			return { rows: db.prepare(sqliteText).all(...(params || [])) };
		}
		const stmt = db.prepare(sqliteText);
		const info = stmt.run(...(params || []));
		if (isInsertReturning) {
			const row = db.prepare('SELECT * FROM comments WHERE id = ?').get(info.lastInsertRowid);
			return { rows: row ? [row] : [] };
		}
		return { rows: [] };
	};
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://itsallpeachy.github.io,http://localhost:4321,http://localhost:3001')
	.split(',').map(s => s.trim());

app.use(cors({
	origin: (origin, cb) => {
		if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
		cb(new Error(`Origin ${origin} not allowed by CORS`));
	}
}));
app.use(express.json({ limit: '10kb' }));

function sanitize(str) {
	return String(str || '').replace(/<[^>]*>/g, '').trim();
}

function escapeHtml(str) {
	return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function adminAuth(req, res, next) {
	const key = process.env.ADMIN_KEY;
	if (!key || req.query.key === key) return next();
	res.status(401).json({ error: 'unauthorized' });
}

app.get('/health', (req, res) => {
	res.json({ status: 'ok', database: usingPostgres ? 'postgresql' : 'sqlite' });
});

app.get('/', (req, res) => {
	res.json({ service: 'itsallpeachy comments api', version: '2.0.1' });
});

app.get('/api/comments/:postId(*)', async (req, res) => {
	try {
		const result = await query(
			'SELECT id, post_id, author, body, parent_id, created_at FROM comments WHERE post_id = $1 ORDER BY created_at ASC',
			[req.params.postId]
		);
		res.json(result.rows);
	} catch (err) {
		console.error('GET comments error:', err);
		res.status(500).json({ error: 'Failed to fetch comments' });
	}
});

app.post('/api/comments/:postId(*)', async (req, res) => {
	try {
		const author = sanitize(req.body.author || '');
		const body = sanitize(req.body.body || '');
		const parent_id = req.body.parent_id ? parseInt(req.body.parent_id, 10) : null;
		if (!author) return res.status(400).json({ error: 'author is required' });
		if (!body) return res.status(400).json({ error: 'body is required' });
		if (author.length > 100) return res.status(400).json({ error: 'author too long (max 100)' });
		if (body.length > 5000) return res.status(400).json({ error: 'body too long (max 5000)' });
		const result = await query(
			`INSERT INTO comments (post_id, author, body, parent_id) VALUES ($1, $2, $3, $4) RETURNING *`,
			[req.params.postId, author, body, parent_id]
		);
		res.status(201).json(result.rows[0]);
	} catch (err) {
		console.error('POST comment error:', err);
		res.status(500).json({ error: 'Failed to post comment' });
	}
});

// Admin: list all comments (JSON)
app.get('/api/admin/comments', adminAuth, async (req, res) => {
	try {
		const result = await query('SELECT * FROM comments ORDER BY created_at DESC');
		res.json({ count: result.rows.length, comments: result.rows });
	} catch (err) {
		console.error('Admin list error:', err);
		res.status(500).json({ error: 'Failed to list comments' });
	}
});

// Admin: delete a comment
app.delete('/api/admin/comments/:id', adminAuth, async (req, res) => {
	try {
		await query('DELETE FROM comments WHERE id = $1', [req.params.id]);
		res.json({ deleted: true });
	} catch (err) {
		console.error('Admin delete error:', err);
		res.status(500).json({ error: 'Failed to delete comment' });
	}
});

// Admin: HTML dashboard (handles delete via ?delete=N)
app.get('/admin', adminAuth, async (req, res) => {
	if (req.query.delete) {
		try {
			await query('DELETE FROM comments WHERE id = $1', [req.query.delete]);
		} catch (err) {
			console.error('Admin delete error:', err);
		}
		return res.redirect(`/admin?key=${encodeURIComponent(req.query.key || '')}`);
	}
	try {
		const result = await query('SELECT * FROM comments ORDER BY created_at DESC');
		const rows = result.rows;
		res.type('html').send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>comments admin</title>
<style>
body{background:#0a0a0a;color:#c8e6c9;font-family:monospace;padding:2rem;max-width:960px;margin:0 auto}
h1{color:#00ff41;border-bottom:1px solid #1a3a1a;padding-bottom:.5rem}
table{width:100%;border-collapse:collapse;margin-top:1rem;font-size:.8rem}
th,td{text-align:left;padding:.5rem;border-bottom:1px solid #1a3a1a;vertical-align:top}
th{color:#00ff41;border-bottom:2px solid #00ff41;font-size:.7rem;text-transform:uppercase;letter-spacing:.1em}
td{color:#a0c4a0}
tr:hover td{background:#0d1f0d}
.id{color:#555;width:3rem}
.post{color:#00d4ff;max-width:12rem;word-break:break-all}
.author{color:#ffb000}
.body{color:#c8e6c9;max-width:20rem;word-break:break-word}
.date{color:#666;white-space:nowrap;font-size:.7rem}
.del a{color:#ff003c;text-decoration:none;font-size:.7rem}
.del a:hover{text-decoration:underline}
.empty{color:#666;font-style:italic;text-align:center;padding:2rem}
.stats{color:#666;font-size:.7rem;margin-top:.5rem}
</style></head>
<body>
<h1>> comments.db</h1>
<p class="stats">${rows.length} comment${rows.length !== 1 ? 's' : ''} · using ${usingPostgres ? 'postgresql' : 'sqlite'}</p>
<table>
<tr><th>id</th><th>post</th><th>author</th><th>body</th><th>date</th><th></th></tr>
${rows.length === 0 ? '<tr><td colspan="6" class="empty">// no comments yet</td></tr>' : rows.map(r => `<tr>
<td class="id">${r.id}</td>
<td class="post">${escapeHtml(r.post_id)}</td>
<td class="author">${escapeHtml(r.author)}</td>
<td class="body">${escapeHtml(r.body)}</td>
<td class="date">${new Date(r.created_at + (usingPostgres ? '' : 'Z')).toLocaleString('en-ZA')}</td>
<td class="del"><a href="?key=${escapeHtml(req.query.key || '')}&delete=${r.id}" onclick="return confirm('delete comment ${r.id}?')">[x]</a></td>
</tr>`).join('\n')}
</table>
</body></html>`);
	} catch (err) {
		console.error('Admin dashboard error:', err);
		res.status(500).send('Failed to load dashboard');
	}
});

app.use((err, req, res, next) => {
	if (err.message?.startsWith('Origin')) {
		return res.status(403).json({ error: err.message });
	}
	console.error('Unhandled error:', err);
	res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
	const mode = usingPostgres
		? `postgresql [host=${pgConfig.connectionString ? new URL(pgConfig.connectionString).hostname : pgConfig.host}]`
		: 'sqlite';
	console.log(`comments api running on http://localhost:${PORT} [${mode}]`);
});
