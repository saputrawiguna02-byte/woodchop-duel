const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
// Tambahan library DynamoDB
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Koneksi ke DynamoDB (Region us-east-1 bawaan Learner Lab)
const ddbClient = new DynamoDBClient({ region: 'us-east-1' });
const docClient = DynamoDBDocumentClient.from(ddbClient);
const TABLE_NAME = 'WoodchopAccounts';

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

function generateTree(length = 150) {
  const tree = [0, 0];
  for (let i = 2; i < length; i++) {
    if (tree[i - 1] !== 0) {
      tree.push(0);
    } else {
      const rand = Math.random();
      if (rand < 0.35) tree.push(1);
      else if (rand < 0.70) tree.push(2);
      else tree.push(0);
    }
  }
  return tree;
}

function generateRoomCode() {
  let code;
  do {
    code = Math.floor(1000 + Math.random() * 9000).toString();
  } while (rooms[code]);
  return code;
}

io.on('connection', (socket) => {
  // 1. Cek atau Buat Akun berdasarkan Device ID
  socket.on('checkAccount', async (deviceId) => {
    try {
      const res = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { deviceId }
      }));
      socket.emit('accountStatus', res.Item || null);
    } catch (err) {
      console.error('Error DynamoDB Get:', err);
      socket.emit('accountStatus', null);
    }
  });

  socket.on('registerAccount', async ({ deviceId, nickname }) => {
    const cleanName = nickname.trim().slice(0, 20) || 'Pemain';
    const newAccount = {
      deviceId,
      nickname: cleanName,
      wins: 0,
      losses: 0,
      createdAt: new Date().toISOString()
    };
    try {
      await docClient.send(new PutCommand({
        TableName: TABLE_NAME,
        Item: newAccount,
        ConditionExpression: 'attribute_not_exists(deviceId)' // Mencegah 1 device bikin 2 akun
      }));
      socket.emit('accountStatus', newAccount);
    } catch (err) {
      socket.emit('errorMsg', 'Perangkat ini sudah memiliki akun!');
    }
  });

  // 2. Buat & Join Room (menyimpan deviceId pemain)
  socket.on('createRoom', ({ nickname, deviceId }) => {
    const code = generateRoomCode();
    rooms[code] = {
      code,
      round: 1,
      status: 'waiting',
      timer: 180,
      interval: null,
      players: {
        blue: { id: socket.id, deviceId, name: nickname.slice(0, 20), ready: false, score: 0, wins: 0, side: 'left', stunUntil: 0, tree: [] },
        red: null
      }
    };
    socket.join(code);
    socket.emit('roomJoined', { code, team: 'blue', room: sanitizeRoom(rooms[code]) });
  });

  socket.on('joinRoom', ({ code, nickname, deviceId }) => {
    const room = rooms[code];
    if (!room) return socket.emit('errorMsg', 'Kode room tidak ditemukan!');
    if (room.players.red) return socket.emit('errorMsg', 'Room sudah penuh!');
    if (room.status !== 'waiting') return socket.emit('errorMsg', 'Pertandingan sudah berjalan!');

    room.players.red = {
      id: socket.id,
      deviceId,
      name: nickname.slice(0, 20),
      ready: false,
      score: 0,
      wins: 0,
      side: 'right',
      stunUntil: 0,
      tree: []
    };
    socket.join(code);
    socket.emit('roomJoined', { code, team: 'red', room: sanitizeRoom(room) });
    io.to(code).emit('updateState', sanitizeRoom(room));
  });

  socket.on('playerReady', ({ code, team }) => {
    const room = rooms[code];
    if (!room || !room.players[team]) return;
    room.players[team].ready = true;

    if (room.players.blue && room.players.red && room.players.blue.ready && room.players.red.ready) {
      startRound(code);
    } else {
      io.to(code).emit('updateState', sanitizeRoom(room));
    }
  });

  socket.on('chop', ({ code, team, side }) => {
    const room = rooms[code];
    if (!room || room.status !== 'playing') return;
    const player = room.players[team];
    if (!player || player.id !== socket.id) return;

    const now = Date.now();
    if (now < player.stunUntil) return;

    player.side = side;
    const incomingBranch = player.tree[1];
    if ((side === 'left' && incomingBranch === 1) || (side === 'right' && incomingBranch === 2)) {
      player.stunUntil = now + 2000;
      io.to(code).emit('updateState', sanitizeRoom(room));
      return;
    }

    player.tree.shift();
    if (player.tree.length < 20) {
      player.tree.push(...generateTree(50).slice(2));
    }
    player.score += 1;

    if (player.score >= 50) {
      endRound(code, team);
    } else {
      io.to(code).emit('updateState', sanitizeRoom(room));
    }
  });

  socket.on('disconnect', () => {
    for (const code in rooms) {
      const room = rooms[code];
      if (room.players.blue?.id === socket.id || room.players.red?.id === socket.id) {
        clearInterval(room.interval);
        io.to(code).emit('opponentLeft');
        delete rooms[code];
      }
    }
  });
});

function startRound(code) {
  const room = rooms[code];
  if (!room) return;
  room.status = 'playing';
  room.timer = 180;

  ['blue', 'red'].forEach((t) => {
    room.players[t].score = 0;
    room.players[t].stunUntil = 0;
    room.players[t].side = t === 'blue' ? 'left' : 'right';
    room.players[t].tree = generateTree(150);
  });

  io.to(code).emit('updateState', sanitizeRoom(room));

  clearInterval(room.interval);
  room.interval = setInterval(() => {
    room.timer -= 1;
    if (room.timer <= 0) {
      const roundWinner = room.players.blue.score >= room.players.red.score ? 'blue' : 'red';
      endRound(code, roundWinner);
    } else {
      io.to(code).emit('timerTick', room.timer);
    }
  }, 1000);
}

async function endRound(code, roundWinner) {
  const room = rooms[code];
  if (!room || room.status !== 'playing') return;
  clearInterval(room.interval);

  room.players[roundWinner].wins += 1;

  if (room.players[roundWinner].wins >= 2) {
    room.status = 'finished';
    const loser = roundWinner === 'blue' ? 'red' : 'blue';

    // Update jumlah menang & kalah ke DynamoDB
    await updateStats(room.players[roundWinner].deviceId, 'wins');
    await updateStats(room.players[loser].deviceId, 'losses');

    io.to(code).emit('matchEnded', { winner: roundWinner, room: sanitizeRoom(room) });
  } else {
    room.status = 'break';
    io.to(code).emit('roundBreak', { winner: roundWinner, room: sanitizeRoom(room) });
    setTimeout(() => {
      if (rooms[code]) {
        room.round += 1;
        startRound(code);
      }
    }, 3500);
  }
}

async function updateStats(deviceId, field) {
  if (!deviceId) return;
  try {
    await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { deviceId },
      UpdateExpression: `SET ${field} = if_not_exists(${field}, :zero) + :inc`,
      ExpressionAttributeValues: { ':inc': 1, ':zero': 0 }
    }));
  } catch (err) {
    console.error('Gagal update statistik DynamoDB:', err);
  }
}

function sanitizeRoom(room) {
  return {
    code: room.code,
    round: room.round,
    status: room.status,
    timer: room.timer,
    players: {
      blue: room.players.blue ? { ...room.players.blue, tree: room.players.blue.tree.slice(0, 12) } : null,
      red: room.players.red ? { ...room.players.red, tree: room.players.red.tree.slice(0, 12) } : null
    }
  };
}

const PORT = 3000;
server.listen(PORT, () => console.log(`Server Woodchop + DynamoDB berjalan di port ${PORT}`));
