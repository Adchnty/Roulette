// سرور رولت لایو با Durable Object (ذخیره‌سازی SQLite برای پلن رایگان)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // مسیر WebSocket → به اتاق اصلی وصل می‌شه
    if (url.pathname === '/ws') {
      const id = env.ROULETTE_ROOM.idFromName('main-room');
      const room = env.ROULETTE_ROOM.get(id);
      return room.fetch(request);
    }

    // بقیه درخواست‌ها → فایل‌های استاتیک (index.html)
    return env.ASSETS.fetch(request);
  }
};

// ================== اتاق رولت ==================
export class RouletteRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // sessionId -> { ws, username }
    this.users = new Map();    // username -> { balance }
    this.bets = [];            // [{ username, id, amount }]
    this.timer = 15;
    this.spinning = false;
    this.roundActive = false;
    this.timerInterval = null;

    // بارگذاری اطلاعات کاربران از حافظه‌ی دائمی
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

  // وقتی پیام از کلاینت می‌آد
  async webSocketMessage(ws, message) {
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    const session = ws._session;
    if (!session) {
      // اولین پیام باید login باشه
      if (data.type === 'login' && data.username) {
        ws._session = { username: data.username };
        this.sessions.set(data.username, ws);

        // اگه کاربر جدید باشه، ۱۰۰۰۰ موجودی اولیه
        if (!this.users.has(data.username)) {
          this.users.set(data.username, { balance: 10000 });
          await this.saveUsers();
        }

        ws.send(JSON.stringify({
          type: 'welcome',
          balance: this.users.get(data.username).balance,
          usersOnline: this.sessions.size,
          history: []
        }));

        // شروع تایمر اگه فعال نیست
        this.startRound();
      }
      return;
    }

    const username = ws._session.username;

    if (data.type === 'bet') {
      if (this.spinning) return;
      // اعتبارسنجی: مبلغ شرط نباید از موجودی بیشتر باشه
      const user = this.users.get(username);
      const currentBets = this.bets.filter(b => b.username === username).reduce((s, b) => s + b.amount, 0);
      if (user.balance < currentBets + data.amount) {
        ws.send(JSON.stringify({ type: 'error', message: 'موجودی کافی نیست' }));
        return;
      }
      // ثبت شرط
      this.bets.push({ username, id: data.betId, amount: data.amount });
      // کم کردن از موجودی و ذخیره
      user.balance -= data.amount;
      await this.saveUsers();
      ws.send(JSON.stringify({ type: 'balance', balance: user.balance }));

      // به همه اعلام کن شرط‌ها عوض شد
      this.broadcastState();
    }
  }

  async webSocketClose(ws) {
    const session = ws._session;
    if (session) {
      this.sessions.delete(session.username);
      this.broadcastState();
    }
  }

  async webSocketError(ws) {
    const session = ws._session;
    if (session) {
      this.sessions.delete(session.username);
    }
  }

  // ارسال پیام به همه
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
    this.broadcast({
      type: 'state',
      usersOnline: this.sessions.size,
      bettorsCount: new Set(this.bets.map(b => b.username)).size,
      totalBet,
      bets: this.bets.map(b => ({ username: b.username, id: b.id, amount: b.amount }))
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

    // یه عدد تصادفی بین 0 تا 36
    const winner = Math.floor(Math.random() * 37);
    const reds = new Set([1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36]);

    // محاسبه‌ی برد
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

    // به همه اعلام کن عدد چیه و بردها چی بود
    this.broadcast({
      type: 'spin_result',
      winner,
      results,
      usersOnline: this.sessions.size
    });

    // به هر کاربر موجودی جدیدش رو بفرست
    for (const [username, ws] of this.sessions.entries()) {
      const u = this.users.get(username);
      if (u) {
        ws.send(JSON.stringify({ type: 'balance', balance: u.balance }));
      }
    }

    this.spinning = false;
    this.bets = [];

    // شروع راند جدید
    setTimeout(() => {
      this.roundActive = false;
      this.startRound();
    }, 4000);
  }
}