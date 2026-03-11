const PRIORITY_MAP = { low: 4, normal: 3, high: 2, urgent: 1 };

function parseMultipart(body, contentType) {
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
    if (!match) throw new Error('No boundary found');
    const boundary = match[1] || match[2];

    const buffer = typeof body === 'string' ? Buffer.from(body, 'binary') : Buffer.from(body);
    const delim = Buffer.from('--' + boundary);
    const parts = [];
    let pos = 0;

    while (pos < buffer.length) {
        const start = buffer.indexOf(delim, pos);
        if (start === -1) break;

        const afterDelim = start + delim.length;
        if (buffer[afterDelim] === 0x2D && buffer[afterDelim + 1] === 0x2D) break;

        const nextDelim = buffer.indexOf(delim, afterDelim);
        if (nextDelim === -1) break;

        const partStart = afterDelim + 2;
        const partEnd = nextDelim - 2;
        const partBuf = buffer.slice(partStart, partEnd);

        const headerEnd = partBuf.indexOf('\r\n\r\n');
        if (headerEnd !== -1) {
            const headerStr = partBuf.slice(0, headerEnd).toString('utf8');
            const bodyData = partBuf.slice(headerEnd + 4);

            const nameMatch = headerStr.match(/name="([^"]+)"/);
            const filenameMatch = headerStr.match(/filename="([^"]+)"/);
            const ctMatch = headerStr.match(/Content-Type:\s*(.+)/i);

            parts.push({
                name: nameMatch ? nameMatch[1] : null,
                filename: filenameMatch ? filenameMatch[1] : null,
                contentType: ctMatch ? ctMatch[1].trim() : null,
                data: bodyData
            });
        }

        pos = nextDelim;
    }

    return parts;
}

async function createSubtask(parentId, name, listId, token) {
    const res = await fetch(`https://api.clickup.com/api/v2/list/${listId}/task`, {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, parent: parentId, status: 'waiting for triage' })
    });
    const result = await res.json();
    if (!res.ok) console.error('Subtask error:', result);
    return result;
}

async function uploadAttachment(taskId, filename, fileBuffer, contentType, token) {
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="${filename}"\r\nContent-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;

    const body = Buffer.concat([Buffer.from(header), fileBuffer, Buffer.from(footer)]);

    const res = await fetch(`https://api.clickup.com/api/v2/task/${taskId}/attachment`, {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body
    });
    const result = await res.json();
    if (!res.ok) console.error('Attachment error:', result);
    return res.ok;
}

export default async function handler(req, res) {
    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const TOKEN = process.env.CLICKUP_API_TOKEN;
    const LIST_ID = process.env.CLICKUP_LIST_ID;
    const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY;

    if (!TOKEN || !LIST_ID) {
        return res.status(500).json({ error: 'Server not configured' });
    }

    try {
        // Parse multipart body
        // Vercel with bodyParser disabled gives us raw buffer
        const rawBody = await getRawBody(req);
        const parts = parseMultipart(rawBody, req.headers['content-type']);

        const dataPart = parts.find(p => p.name === 'data');
        if (!dataPart) throw new Error('No report data found');
        const data = JSON.parse(dataPart.data.toString());

        // Verify Turnstile token
        if (TURNSTILE_SECRET && data.turnstileToken) {
            const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    secret: TURNSTILE_SECRET,
                    response: data.turnstileToken
                })
            });
            const verify = await verifyRes.json();
            if (!verify.success) {
                return res.status(403).json({ error: 'Verification failed. Please try again.' });
            }
        } else if (TURNSTILE_SECRET) {
            return res.status(403).json({ error: 'Verification required.' });
        }

        const typeEmoji = { bug: '🐛', crash: '💥', exploit: '⚠️', hacking: '🚫', suggestion: '💡', other: '📝' };
        const emoji = typeEmoji[data.type] || '📝';
        const priorityLabel = { low: '🟢 Low', normal: '🟡 Normal', high: '🟠 High', urgent: '🔴 Urgent' };

        // Create main task
        const taskRes = await fetch(`https://api.clickup.com/api/v2/list/${LIST_ID}/task`, {
            method: 'POST',
            headers: { 'Authorization': TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: `${emoji} [${data.type.toUpperCase()}] ${data.title}`,
                description: data.description,
                priority: PRIORITY_MAP[data.priority] ?? 3,
                tags: [data.type],
                status: 'waiting for triage'
            })
        });

        const task = await taskRes.json();
        if (!taskRes.ok) throw new Error(task.err || 'Failed to create task');

        const parentId = task.id;

        // Subtasks
        const reporterParts = [];
        if (data.ign) reporterParts.push(data.ign);
        if (data.discord) reporterParts.push(`(${data.discord})`);
        if (reporterParts.length > 0) {
            await createSubtask(parentId, `📋 Reporter: ${reporterParts.join(' ')}`, LIST_ID, TOKEN);
        }

        const infoParts = [];
        if (data.world) infoParts.push(`World: ${data.world}`);
        if (data.mcversion) infoParts.push(`Version: ${data.mcversion}`);
        if (data.rank) infoParts.push(`Rank: ${data.rank}`);
        if (infoParts.length > 0) {
            await createSubtask(parentId, `🌍 ${infoParts.join(' | ')}`, LIST_ID, TOKEN);
        }

        await createSubtask(parentId, `${priorityLabel[data.priority] || '🟡 Normal'} Priority`, LIST_ID, TOKEN);

        // Upload attachments
        const files = parts.filter(p => p.name === 'files' && p.filename);
        for (const file of files) {
            await uploadAttachment(parentId, file.filename, file.data, file.contentType, TOKEN);
        }

        return res.status(200).json({
            success: true,
            message: 'Report submitted',
            taskId: task.id,
            taskUrl: task.url
        });

    } catch (err) {
        console.error('Submit error:', err);
        return res.status(400).json({ error: err.message });
    }
}

// Read raw body from request
function getRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

// Disable Vercel's default body parser so we get the raw multipart data
export const config = {
    api: { bodyParser: false }
};
