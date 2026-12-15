// سرور رولت لایو با Durable Object (SQLite)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      const id = env.ROULETTE_ROOM.idFromName('main-room');
      const room = env.ROULETTE_ROOM.get(id);
      return room.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};

export class RouletteRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // username -> ws
    this.users = new Map();    // username -> { balance }
    this.bets = [];            // [{ username, id, amount }]
    this.timer = 15;
    this.spinning = false;
    this.roundActive = false;
    this.timerInterval = null;

    this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get('users');
      if (saved) {
        this.users = new Map(Object.entries(saved));
      }
    });
  }

  async saveUsers() {
    await this.state.storage.put('users', Object.fromEntries(this.users));
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    // اولین پیام: ورود کاربر
    if (!ws._username) {
      if (data.type === 'login' && data.username) {
        const username = data.username;
        ws._username = username;
        this.sessions.set(username, ws);

        if (!this.users.has(username)) {
          this.users.set(username, { balance: 10000 });
          await this.saveUsers();
        }

        ws.send(JSON.stringify({
          type: 'welcome',
          balance: this.users.get(username).balance,
          usersOnline: this.sessions.size
        }));

        this.startRound();
        this.broadcastState();
      }
      return;
    }

    const username = ws._username;

    if (data.type === 'bet') {
      if (this.spinning) return;
      const amount = Math.floor(Number(data.amount));
      if (!amount || amount <= 0) return;

      const user = this.users.get(username);
      if (!user) return;

      const currentBets = this.bets
        .filter(b => b.username === username)
        .reduce((s, b) => s + b.amount, 0);

      if (user.balance < currentBets + amount) {
        ws.send(JSON.stringify({ type: 'error', message: 'موجودی کافی نیست' }));
        return;
      }

      this.bets.push({ username, id: String(data.betId), amount });
      user.balance -= amount;
      await this.saveUsers();

      ws.send(JSON.stringify({ type: 'balance', balance: user.balance }));
      this.broadcastState();
    }
  }

  async webSocketClose(ws) {
    const username = ws._username;
    if (username) {
      this.sessions.delete(username);
      this.broadcastState();
    }
  }

  async webSocketError(ws) {
    const username = ws._username;
    if (username) {
      this.sessions.delete(username);
      this.broadcastState();
    }
  }

  broadcast(obj) {
    const msg = JSON.stringify(obj);
    for (const ws of this.sessions.values()) {
      try {
        ws.send(msg);
      } catch {}
    }
  }

  broadcastState() {
    const totalBet = this.bets.reduce((s, b) => s + b.amount, 0);
    const bettors = new Set(this.bets.map(b => b.username)).size;

    this.broadcast({
      type: 'state',
      usersOnline: this.sessions.size,
      bettorsCount: bettors,
      totalBet,
      bets: this.bets
    });
  }

  startRound() {
    if (this.roundActive) return;
    this.roundActive = true;
    this.spinning = false;
    this.bets = [];
    this.timer = 15;

    this.broadcast({ type: 'timer', value: this.timer });
    this.broadcastState();

    this.timerInterval = setInterval(async () => {
      this.timer--;
      this.broadcast({ type: 'timer', value: this.timer });

      if (this.timer <= 0) {
        clearInterval(this.timerInterval);
        await this.spin();
      }
    }, 1000);
  }

  async spin() {
    this.spinning = true;
    this.broadcast({ type: 'spin_start' });

    const winner = Math.floor(Math.random() * 37);
    const reds = new Set([1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36]);

    const results = [];
    for (const bet of this.bets) {
      let mult = 0;
      if (bet.id === winner.toString()) mult = 36;
      else if (bet.id === 'red' && reds.has(winner)) mult = 2;
      else if (bet.id === 'black' && winner !== 0 && !reds.has(winner)) mult = 2;
      else if (bet.id === 'even' && winner !== 0 && winner % 2 === 0) mult = 2;
      else if (bet.id === 'odd' && winner % 2 !== 0) mult = 2;
      else if (bet.id === '1-18' && winner >= 1 && winner <= 18) mult = 2;
      else if (bet.id === '19-36' && winner >= 19 && winner <= 36) mult = 2;
      else if (bet.id === '1-12' && winner >= 1 && winner <= 12) mult = 3;
      else if (bet.id === '13-24' && winner >= 13 && winner <= 24) mult = 3;
      else if (bet.id === '25-36' && winner >= 25 && winner <= 36) mult = 3;

      if (mult > 0) {
        const user = this.users.get(bet.username);
        if (user) {
          user.balance += bet.amount * mult;
          results.push({ username: bet.username, win: bet.amount * mult });
        }
      }
    }

    await this.saveUsers();

    this.broadcast({
      type: 'spin_result',
      winner,
      results,
      usersOnline: this.sessions.size
    });

    for (const [username, ws] of this.sessions.entries()) {
      const u = this.users.get(username);
      if (u) {
        ws.send(JSON.stringify({ type: 'balance', balance: u.balance }));
      }
    }

    this.spinning = false;
    this.bets = [];
    this.broadcastState();

    setTimeout(() => {
      this.roundActive = false;
      this.startRound();
    }, 4000);
  }
}