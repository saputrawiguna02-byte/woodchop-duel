const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

// Generator Pohon: 0 = AMAN, 1 = RANTING_KIRI, 2 = RANTING_KANAN
function generateTree(length = 150) {
  const tree = [0, 0]; // 2 segmen awal pasti aman
  for (let i = 2; i < length; i++) {
    if (tree[i - 1] !== 0) {
      tree.push(0); // Wajib aman setelah ranting agar tidak mustahil dihindari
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
  socket.on('createRoom', (nickname) => {
    const code = generateRoomCode();
    rooms[code] = {
      code,
      round: 1,
      status: 'waiting', // waiting, playing, break, finished
      timer: 180, // 3 menit per ronde
      interval: null,
      players: {
        blue: { id: socket.id, name: nickname.slice(0, 20) || 'Biru', ready: false, score: 0, wins: 0, side: 'left', stunUntil: 0, tree: [] },
        red: null
      }
    };
    socket.join(code);
    socket.emit('roomJoined', { code, team: 'blue', room: sanitizeRoom(rooms[code]) });
  });

  socket.on('joinRoom', ({ code, nickname }) => {
    const room = rooms[code];
    if (!room) return socket.emit('errorMsg', 'Kode room tidak ditemukan!');
    if (room.players.red) return socket.emit('errorMsg', 'Room sudah penuh!');
    if (room.status !== 'waiting') return socket.emit('errorMsg', 'Pertandingan sudah berjalan!');

    room.players.red = {
      id: socket.id,
      name: nickname.slice(0, 20) || 'Merah',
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
    if (now < player.stunUntil) return; // Masih kena stun

    player.side = side;

    // Cek ranting yang turun menimpa pemain (segmen indeks 1 akan turun ke indeks 0)
    const incomingBranch = player.tree[1];
    if ((side === 'left' && incomingBranch === 1) || (side === 'right' && incomingBranch === 2)) {
      player.stunUntil = now + 2000; // Stun 2 detik
      io.to(code).emit('playerStunned', { team, stunUntil: player.stunUntil });
      io.to(code).emit('updateState', sanitizeRoom(room));
      return;
    }

    // Tebang berhasil
    player.tree.shift();
    if (player.tree.length < 20) {
      player.tree.push(...generateTree(50).slice(2));
    }
    player.score += 1;

    // Cek target 50 tebangan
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
      // Tie-breaker waktu habis
      const bScore = room.players.blue.score;
      const rScore = room.players.red.score;
      const roundWinner = bScore >= rScore ? 'blue' : 'red';
      endRound(code, roundWinner);
    } else {
      io.to(code).emit('timerTick', room.timer);
    }
  }, 1000);
}

function endRound(code, roundWinner) {
  const room = rooms[code];
  if (!room || room.status !== 'playing') return;
  clearInterval(room.interval);

  room.players[roundWinner].wins += 1;

  // Cek pemenang BO3 (2 kemenangan)
  if (room.players[roundWinner].wins >= 2) {
    room.status = 'finished';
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
server.listen(PORT, () => console.log(`Server Woodchop berjalan di port ${PORT}`));
