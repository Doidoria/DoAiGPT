require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const { OpenAI } = require('openai');

const app = express();

// Vercel 프록시 뒤에서 실제 클라이언트 IP(X-Forwarded-For)를 쓰기 위함 (rate limit 키)
app.set('trust proxy', 1);

/* ───────── CORS: 허용 출처만 ─────────
 * ALLOWED_ORIGINS="https://a.com,https://b.com" (쉼표 구분)
 * 미설정 시 로컬 개발 주소만 허용 */
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

app.use(
    cors({
        origin: (origin, callback) => {
            // origin 없음 = 브라우저가 아닌 요청(헬스체크 등). CORS로 막을 대상이 아니므로 통과
            if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
            return callback(null, false); // CORS 헤더를 붙이지 않음 → 브라우저가 차단
        },
        methods: ['GET', 'POST'],
    })
);

// 요청 본문 크기 제한
app.use(express.json({ limit: '100kb' }));

/* ───────── Rate limit ─────────
 * 주의: 메모리 저장소라 서버리스 인스턴스별로 따로 계산됨 (완전한 차단은 아님) */
const chatLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_PER_MINUTE) || 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' },
});

const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
});

/* ───────── 입력 검증 ───────── */
const ALLOWED_ROLES = new Set(['user', 'assistant']); // system 등 클라이언트 주입 차단
const MAX_MESSAGES = 20; // 최근 N개만 전달
const MAX_MESSAGE_CHARS = 8000; // 메시지 1개 최대 길이
const MAX_TOTAL_CHARS = 32000; // 전체 길이
const MAX_COMPLETION_TOKENS = 1024; // 응답 토큰 상한 (비용 제한)

class ValidationError extends Error {}

const sanitizeMessages = (raw) => {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new ValidationError('messages 배열이 필요합니다.');
    }

    const cleaned = raw.map((m) => {
        if (!m || typeof m !== 'object') throw new ValidationError('잘못된 메시지 형식입니다.');
        if (!ALLOWED_ROLES.has(m.role)) throw new ValidationError('허용되지 않은 role입니다.');
        if (typeof m.content !== 'string' || m.content.trim() === '') {
            throw new ValidationError('메시지 내용이 비어 있습니다.');
        }
        if (m.content.length > MAX_MESSAGE_CHARS) {
            throw new ValidationError(`메시지는 ${MAX_MESSAGE_CHARS}자 이하로 입력해주세요.`);
        }
        // role, content 외 필드는 버림
        return { role: m.role, content: m.content };
    });

    // 최근 메시지 기준으로 개수·전체 길이 제한 (오래된 것부터 잘라냄)
    const result = [];
    let total = 0;
    for (let i = cleaned.length - 1; i >= 0 && result.length < MAX_MESSAGES; i--) {
        total += cleaned[i].content.length;
        if (total > MAX_TOTAL_CHARS) break;
        result.unshift(cleaned[i]);
    }

    if (result.length === 0 || result[result.length - 1].role !== 'user') {
        throw new ValidationError('마지막 메시지는 user 메시지여야 합니다.');
    }
    return result;
};

// 테스트용 엔드포인트
app.get('/api/test', (req, res) => {
    res.send('AI Server is running on Vercel!');
});

// 채팅 응답 API
app.post('/api/chat', chatLimiter, async (req, res) => {
    let messages;
    try {
        messages = sanitizeMessages(req.body?.messages);
    } catch (error) {
        if (error instanceof ValidationError) {
            return res.status(400).json({ error: error.message });
        }
        throw error;
    }

    try {
        const completion = await client.chat.completions.create({
            model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
            messages,
            max_completion_tokens: MAX_COMPLETION_TOKENS,
        });

        const aiResponse = completion.choices[0]?.message?.content ?? '';
        return res.json({ response: aiResponse });
    } catch (error) {
        // 상세 내용은 서버 로그에만 남기고, 클라이언트에는 일반 메시지만 반환
        console.error('❌ OpenAI API 오류:', error.status, error.message);

        if (error.status === 429) {
            return res.status(503).json({ error: 'AI 서비스가 혼잡합니다. 잠시 후 다시 시도해주세요.' });
        }
        return res.status(502).json({ error: 'AI 응답을 가져오지 못했습니다.' });
    }
});

// 전역 에러 핸들러 (JSON 파싱 실패·본문 크기 초과 등)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
        return res.status(413).json({ error: '요청이 너무 큽니다.' });
    }
    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: '잘못된 JSON 형식입니다.' });
    }
    console.error('❌ 서버 오류:', err);
    return res.status(500).json({ error: '서버 내부 오류가 발생했습니다.' });
});

// Vercel이 서버를 실행할 수 있도록 app을 내보냅니다.
module.exports = app;
