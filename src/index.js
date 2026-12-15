export default {
  async fetch(request, env) {
    // درخواست‌های معمولی رو به فایل‌های استاتیک (index.html) پاس بده
    return env.ASSETS.fetch(request);
  }
};

// کلاس اتاق بازی (فعلاً خالی، در قدم‌های بعد پر می‌شه)
export class RouletteRoom {
  constructor(state, env) {
    this.state = state;
  }
  async fetch(request) {
    return new Response("اتاق رولت آماده است", { status: 200 });
  }
}