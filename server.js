require('dotenv').config();
const express = require('express');
const cors = require('cors');

// Use global fetch if available (Node 18+), otherwise use node-fetch
const fetch = globalThis.fetch || ((...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args)));

const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));

// Proxy endpoint for Cloudflare AI
app.post('/api/generate', async (req, res) => {
    console.log(`[${new Date().toISOString()}] Generation request received...`);
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const modelId = req.body.modelId || '@cf/stabilityai/stable-diffusion-xl-base-1.0';

    if (!accountId || !apiToken) {
        return res.status(500).json({ error: 'Server configuration error: Missing Cloudflare credentials' });
    }

    const { modelId: _, ...data } = req.body;

    try {
        const response = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${modelId}`,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(data)
            }
        );

        if (!response.ok) {
            const errorResult = await response.json();
            console.error(`Cloudflare API Error: ${response.status}`);
            // Extract meaningful error message if possible
            const cfError = errorResult.errors?.[0]?.message || errorResult.messages?.[0] || 'Cloudflare API Error';
            return res.status(response.status).json({
                error: cfError,
                details: errorResult
            });
        }

        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
            const result = await response.json();
            res.json(result);
        } else {
            const buffer = await response.arrayBuffer();
            res.set('Content-Type', contentType);
            res.send(Buffer.from(buffer));
        }
    } catch (error) {
        console.error('Proxy Error:', error);
        res.status(500).json({ error: 'Internal Server Error', details: error.message });
    }
});

// Proxy endpoint for ImgBB Upload
app.post('/api/upload', async (req, res) => {
    const apiKey = process.env.IMGBB_API_KEY;
    const { image } = req.body; // Expecting base64 string

    if (!apiKey) {
        return res.status(500).json({ error: 'Server configuration error: Missing ImgBB API key' });
    }

    if (!image) {
        return res.status(400).json({ error: 'Missing image data' });
    }

    try {
        const formData = new URLSearchParams();
        formData.append('image', image);

        const response = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
            method: 'POST',
            body: formData,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        });

        const result = await response.json();
        if (!response.ok) {
            return res.status(response.status).json(result);
        }
        res.json(result);
    } catch (error) {
        console.error('Upload Error:', error);
        res.status(500).json({ error: 'Internal Server Error', details: error.message });
    }
});

// Endpoint for Prompt Enhancement
app.post('/api/enhance-prompt', async (req, res) => {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const { prompt } = req.body;

    if (!accountId || !apiToken) {
        return res.status(500).json({ error: 'Server configuration error' });
    }

    try {
        const response = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/meta/llama-3-8b-instruct`,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    messages: [
                        { role: 'system', content: 'You are a prompt engineering expert. Rewrite the user\'s image generation prompt to be more descriptive, detailed, and artistic for better results in Stable Diffusion. Keep it under 100 words. Output ONLY the enhanced prompt text, no quotes or explanations.' },
                        { role: 'user', content: prompt }
                    ]
                })
            }
        );

        const result = await response.json();
        if (!response.ok) {
            return res.status(response.status).json(result);
        }

        const enhancedPrompt = result.result.response;
        res.json({ enhancedPrompt });
    } catch (error) {
        console.error('Enhance Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', message: 'Server is running' });
});

// Proxy for direct downloads to bypass CORS
app.get('/api/proxy-download', async (req, res) => {
    const { url, filename } = req.query;
    if (!url) return res.status(400).send('Missing URL');

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Failed to fetch image: ${response.statusText}`);

        const contentType = response.headers.get('content-type');
        const buffer = await response.arrayBuffer();

        res.set({
            'Content-Type': contentType,
            'Content-Disposition': `attachment; filename="${filename || 'download.png'}"`,
            'Access-Control-Allow-Origin': '*'
        });

        res.send(Buffer.from(buffer));
    } catch (error) {
        console.error('Download Proxy Error:', error);
        res.status(500).send('Failed to download image');
    }
});

// Socket.io Logic for Community Chat
io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);

    socket.on('join-chat', (username) => {
        socket.username = username || 'Anonymous';
        socket.broadcast.emit('user-joined', { username: socket.username });
    });

    socket.on('send-message', (data) => {
        // Server-side verification: Only panthpatelp5@gmail.com is allowed to send messages
        if (data.email !== 'panthpatelp5@gmail.com') {
            console.log(`[AUTH] Blocked message from unauthorized user: ${data.username} (${data.email})`);
            return;
        }

        const messageData = {
            username: socket.username || 'Anonymous',
            message: data.message,
            fileUrl: data.fileUrl || null,
            fileUrls: data.fileUrls || [],
            fileType: data.fileType || 'text',
            fileName: data.fileName || null,
            timestamp: new Date().toLocaleTimeString()
        };
        // Use broadcast so the sender doesn't get their own message back (we'll add it locally for speed)
        socket.broadcast.emit('new-message', messageData);
    });

    socket.on('typing', (data) => {
        socket.broadcast.emit('user-typing', { username: socket.username });
    });

    socket.on('stop-typing', () => {
        socket.broadcast.emit('user-stop-typing', { username: socket.username });
    });

    socket.on('disconnect', () => {
        console.log('A user disconnected:', socket.id);
        if (socket.username) {
            socket.broadcast.emit('user-left', { username: socket.username });
        }
    });
});

http.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
});
