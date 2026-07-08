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

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:4321,http://localhost:3001')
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

app.get('/health', (req, res) => {
	res.json({ status: 'ok', database: usingPostgres ? 'postgresql' : 'sqlite' });
});

app.get('/', (req, res) => {
	res.json({ service: 'itsallpeachy comments api', version: '2.0.0' });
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
