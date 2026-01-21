const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs'); // [BARU] Library enkripsi

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    maxHttpBufferSize: 50 * 1024 * 1024 
});

const PORT = 3000;
const SECRET_KEY = "rahasia_jarkom_2025";

app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// KONEKSI DATABASE
const dbPool = mysql.createPool({
    host: 'localhost', user: 'root', password: '', database: 'netmon_chat'
});

dbPool.getConnection().then(c => { console.log('✅ DATABASE CONNECTED'); c.release(); }).catch(e => console.error(e));

let activeUsers = {};
let totalGlobalMessages = 0;

(async () => { try { const [r] = await dbPool.query('SELECT COUNT(*) as c FROM messages'); totalGlobalMessages = r[0].c; } catch (e) {} })();

// --- [BARU] API REGISTER ---
app.post('/register', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ message: "Username & Password wajib diisi!" });

    try {
        // 1. Cek apakah username sudah ada
        const [existing] = await dbPool.query("SELECT * FROM users WHERE username = ?", [username]);
        if (existing.length > 0) return res.status(400).json({ message: "Username sudah dipakai!" });

        // 2. Enkripsi Password (Hashing)
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // 3. Simpan ke Database
        await dbPool.query("INSERT INTO users (username, password) VALUES (?, ?)", [username, hashedPassword]);
        
        res.json({ message: "Registrasi berhasil! Silakan login." });
    } catch (err) {
        res.status(500).json({ message: "Database error" });
    }
});

// --- [UPDATE] API LOGIN DENGAN PASSWORD ---
app.post('/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ message: "Username & Password wajib diisi!" });

    try {
        // 1. Cari user di database
        const [users] = await dbPool.query("SELECT * FROM users WHERE username = ?", [username]);
        if (users.length === 0) return res.status(400).json({ message: "Username tidak ditemukan!" });

        const user = users[0];

        // 2. Cek Password (Bandingkan input dengan Hash di DB)
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ message: "Password salah!" });

        // 3. Jika benar, buat Token JWT
        const token = jwt.sign({ username: user.username }, SECRET_KEY, { expiresIn: '1h' });
        res.json({ token, username: user.username });

    } catch (err) {
        res.status(500).json({ message: "Login error" });
    }
});

// --- BAGIAN SOCKET.IO (TIDAK BERUBAH) ---
io.use((socket, next) => {
    const token = socket.handshake.auth.token;
    if (!token) return next(new Error("Auth error"));
    jwt.verify(token, SECRET_KEY, (err, decoded) => {
        if (err) return next(new Error("Auth error"));
        socket.user = decoded; 
        next();
    });
});

io.on('connection', (socket) => {
    const myName = socket.user.username;
    const defaultAvatar = `https://ui-avatars.com/api/?name=${myName}&background=0F172A&color=fff&bold=true`;
    
    activeUsers[socket.id] = { username: myName, avatar: defaultAvatar };

    io.emit('update_user_list', Object.values(activeUsers));
    io.emit('server_stats', { online: Object.keys(activeUsers).length, messages: totalGlobalMessages });

    socket.on('get_history', async (partnerName) => {
        try {
            const sql = `SELECT * FROM messages WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?) ORDER BY created_at ASC`;
            const [rows] = await dbPool.query(sql, [myName, partnerName, partnerName, myName]);
            const history = rows.map(row => ({
                from: row.sender, to: row.receiver, text: row.message_text, type: row.message_type, image: row.image_data, timestamp: row.created_at, isRead: row.is_read
            }));
            socket.emit('history_data', { partner: partnerName, messages: history });
        } catch (err) { console.error(err); }
    });

    socket.on('mark_as_read', async (senderName) => {
        try {
            await dbPool.query(`UPDATE messages SET is_read = 1 WHERE sender = ? AND receiver = ? AND is_read = 0`, [senderName, myName]);
            const targetSocketId = Object.keys(activeUsers).find(k => activeUsers[k].username === senderName);
            if (targetSocketId) io.to(targetSocketId).emit('messages_read_update', { by: myName });
        } catch (e) {}
    });

    socket.on('private_message', async ({ toUsername, text, type = 'text', image = null }) => {
        const targetSocketId = Object.keys(activeUsers).find(k => activeUsers[k].username === toUsername);
        try {
            await dbPool.query(`INSERT INTO messages (sender, receiver, message_text, message_type, image_data, is_read) VALUES (?, ?, ?, ?, ?, 0)`, [myName, toUsername, text, type, image]);
            totalGlobalMessages++;
            io.emit('server_stats', { online: Object.keys(activeUsers).length, messages: totalGlobalMessages });
            const msgData = { from: myName, to: toUsername, text, type, image, timestamp: new Date(), isRead: 0 };
            if (targetSocketId) io.to(targetSocketId).emit('private_message', msgData);
            socket.emit('private_message', msgData);
        } catch (e) {}
    });

    // WebRTC Signaling
    socket.on('call_user', (d) => { const t = Object.keys(activeUsers).find(k => activeUsers[k].username === d.userToCall); if(t) io.to(t).emit('incoming_call', { signal: d.signalData, from: d.from }); });
    socket.on('answer_call', (d) => { const t = Object.keys(activeUsers).find(k => activeUsers[k].username === d.to); if(t) io.to(t).emit('call_accepted', d.signal); });
    socket.on('end_call', (d) => { const t = Object.keys(activeUsers).find(k => activeUsers[k].username === d.to); if(t) io.to(t).emit('call_ended'); });

    socket.on('update_profile', (img) => { if(activeUsers[socket.id]) { activeUsers[socket.id].avatar = img; io.emit('update_user_list', Object.values(activeUsers)); socket.emit('profile_updated'); }});
    socket.on('typing_start', (to) => { const t = Object.keys(activeUsers).find(k => activeUsers[k].username === to); if(t) io.to(t).emit('partner_typing', { from: myName, isTyping: true }); });
    socket.on('typing_stop', (to) => { const t = Object.keys(activeUsers).find(k => activeUsers[k].username === to); if(t) io.to(t).emit('partner_typing', { from: myName, isTyping: false }); });
    socket.on('disconnect', () => { delete activeUsers[socket.id]; io.emit('update_user_list', Object.values(activeUsers)); io.emit('server_stats', { online: Object.keys(activeUsers).length, messages: totalGlobalMessages }); });
    socket.on('ping_check', (ts) => socket.emit('pong_check', ts));
});

server.listen(PORT, () => { console.log(`SERVER RUNNING ON http://localhost:${PORT}`); });