const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3102;
const CLICKUP_TOKEN = process.env.CLICKUP_API_TOKEN || '';
const CLICKUP_LIST_ID = process.env.CLICKUP_LIST_ID || '';

const PRIORITY_MAP = { low: 4, normal: 3, high: 2, urgent: 1 };

const MIME = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
};

function parseMultipart(req) {
    return new Promise((resolve, reject) => {
        const match = (req.headers['content-type'] || '').match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
        if (!match) return reject(new Error('No boundary found'));
        const boundary = match[1] || match[2];

        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            try {
                const buffer = Buffer.concat(chunks);
                const delim = Buffer.from('--' + boundary);
                const parts = [];
                let pos = 0;

                while (pos < buffer.length) {
                    const start = buffer.indexOf(delim, pos);
                    if (start === -1) break;

                    const afterDelim = start + delim.length;
                    // Check for closing delimiter (--)
                    if (buffer[afterDelim] === 0x2D && buffer[afterDelim + 1] === 0x2D) break;

                    // Find next delimiter
                    const nextDelim = buffer.indexOf(delim, afterDelim);
                    if (nextDelim === -1) break;

                    // Extract this part (skip \r\n after delimiter)
                    const partStart = afterDelim + 2; // skip \r\n
                    const partEnd = nextDelim - 2; // strip trailing \r\n before next delimiter
                    const partBuf = buffer.slice(partStart, partEnd);

                    // Split headers from body at \r\n\r\n
                    const headerEnd = partBuf.indexOf('\r\n\r\n');
                    if (headerEnd !== -1) {
                        const headerStr = partBuf.slice(0, headerEnd).toString('utf8');
                        const body = partBuf.slice(headerEnd + 4);

                        const nameMatch = headerStr.match(/name="([^"]+)"/);
                        const filenameMatch = headerStr.match(/filename="([^"]+)"/);
                        const ctMatch = headerStr.match(/Content-Type:\s*(.+)/i);

                        parts.push({
                            name: nameMatch ? nameMatch[1] : null,
                            filename: filenameMatch ? filenameMatch[1] : null,
                            contentType: ctMatch ? ctMatch[1].trim() : null,
                            data: body
                        });
                    }

                    pos = nextDelim;
                }

                resolve(parts);
            } catch (err) {
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

async function createClickUpSubtask(parentId, name) {
    const res = await fetch(`https://api.clickup.com/api/v2/list/${CLICKUP_LIST_ID}/task`, {
        method: 'POST',
        headers: {
            'Authorization': CLICKUP_TOKEN,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            name,
            parent: parentId,
            status: 'waiting for triage'
        })
    });
    const result = await res.json();
    if (!res.ok) {
        console.error('Subtask error:', result);
        return null;
    }
    console.log(`  ↳ Subtask: ${name}`);
    return result;
}

async function createClickUpTask(data) {
    if (!CLICKUP_TOKEN || !CLICKUP_LIST_ID) {
        console.log('⚠️  ClickUp not configured, skipping task creation');
        return { success: false, reason: 'not configured' };
    }

    const typeEmoji = { bug: '🐛', crash: '💥', exploit: '⚠️', hacking: '🚫', suggestion: '💡', other: '📝' };
    const emoji = typeEmoji[data.type] || '📝';
    const priorityLabel = { low: '🟢 Low', normal: '🟡 Normal', high: '🟠 High', urgent: '🔴 Urgent' };

    // Main task — just title + description
    const taskBody = {
        name: `${emoji} [${data.type.toUpperCase()}] ${data.title}`,
        description: data.description,
        priority: PRIORITY_MAP[data.priority] ?? 3,
        tags: [data.type],
        status: 'waiting for triage'
    };

    const res = await fetch(`https://api.clickup.com/api/v2/list/${CLICKUP_LIST_ID}/task`, {
        method: 'POST',
        headers: {
            'Authorization': CLICKUP_TOKEN,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(taskBody)
    });

    const result = await res.json();
    if (!res.ok) {
        console.error('ClickUp error:', result);
        return { success: false, reason: result.err || 'API error' };
    }

    console.log(`✅ Task created: ${result.id} — ${result.name}`);

    // Create subtasks for info
    const parentId = result.id;

    // 📋 Reporter subtask
    const reporterParts = [];
    if (data.ign) reporterParts.push(data.ign);
    if (data.discord) reporterParts.push(`(${data.discord})`);
    if (reporterParts.length > 0) {
        await createClickUpSubtask(parentId, `📋 Reporter: ${reporterParts.join(' ')}`);
    }

    // 🌍 Server info subtask
    const infoParts = [];
    if (data.world) infoParts.push(`World: ${data.world}`);
    if (data.mcversion) infoParts.push(`Version: ${data.mcversion}`);
    if (data.rank) infoParts.push(`Rank: ${data.rank}`);
    if (infoParts.length > 0) {
        await createClickUpSubtask(parentId, `🌍 ${infoParts.join(' | ')}`);
    }

    // 🔴 Priority subtask
    await createClickUpSubtask(parentId, `${priorityLabel[data.priority] || '🟡 Normal'} Priority`);

    return { success: true, taskId: result.id, taskUrl: result.url };
}

async function uploadAttachment(taskId, filename, fileBuffer, contentType) {
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="${filename}"\r\nContent-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;

    const body = Buffer.concat([
        Buffer.from(header),
        fileBuffer,
        Buffer.from(footer)
    ]);

    const res = await fetch(`https://api.clickup.com/api/v2/task/${taskId}/attachment`, {
        method: 'POST',
        headers: {
            'Authorization': CLICKUP_TOKEN,
            'Content-Type': `multipart/form-data; boundary=${boundary}`
        },
        body
    });

    const result = await res.json();
    if (!res.ok) {
        console.error('Attachment upload error:', result);
        return false;
    }
    console.log(`📎 Attachment uploaded: ${filename}`);
    return true;
}

const server = http.createServer(async (req, res) => {
    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    // API: Submit report
    if (req.method === 'POST' && req.url === '/api/submit') {
        try {
            const parts = await parseMultipart(req);

            console.log(`📥 Received ${parts.length} parts:`, parts.map(p => `${p.name}${p.filename ? ` (${p.filename})` : ''}`));

            // Extract JSON data
            const dataPart = parts.find(p => p.name === 'data');
            if (!dataPart) throw new Error('No report data found');
            const data = JSON.parse(dataPart.data.toString());

            console.log('\n📋 New report:', JSON.stringify(data, null, 2));

            // Create ClickUp task
            const task = await createClickUpTask(data);

            // Upload file attachments if task was created
            const files = parts.filter(p => p.name === 'files' && p.filename);
            if (task.success && files.length > 0) {
                for (const file of files) {
                    await uploadAttachment(task.taskId, file.filename, file.data, file.contentType);
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                message: 'Report submitted',
                taskId: task.taskId || null,
                taskUrl: task.taskUrl || null
            }));
        } catch (err) {
            console.error('Submit error:', err);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Static file serving
    let filePath = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    filePath = path.join(__dirname, filePath);

    const ext = path.extname(filePath);
    const contentType = MIME[ext] || 'application/octet-stream';

    try {
        const content = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content);
    } catch {
        res.writeHead(404);
        res.end('Not found');
    }
});

server.listen(PORT, () => {
    console.log(`🚀 Bug report server running at http://localhost:${PORT}`);
    console.log(`📋 ClickUp: ${CLICKUP_TOKEN ? 'configured' : 'NOT configured'} | List: ${CLICKUP_LIST_ID || 'none'}`);
});
