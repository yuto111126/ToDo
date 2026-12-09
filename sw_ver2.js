// 朝ToDo ver2 - Service Worker
const SRV = new URL(self.location).searchParams.get('srv') || '';

self.addEventListener('push', (e) => {
  e.waitUntil(
    (async () => {
      let title = '今日のToDo';
      let body = 'アプリを開いて確認してください。';
      try {
        const sub = await self.registration.pushManager.getSubscription();
        const r = await fetch(SRV + '/today', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        const d = await r.json();
        if (d.items && d.items.length) {
          title = '今日のToDo（' + d.items.length + '件）';
          body = d.items.map((x) => '・' + x).join('\n');
        }
      } catch (_) {}
      await self.registration.showNotification(title, { body, icon: 'icon_ver2.png' });
    })()
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.openWindow('./todo-notify_ver2.html'));
});
