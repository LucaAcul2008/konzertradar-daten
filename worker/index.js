// Gibt die Konzertdaten nur an die App heraus.
//
// Die App ruft https://<worker>/<SCHLUESSEL>/<datei>.json auf. Ohne den
// richtigen Schlüssel gibt es 404. Der Schlüssel steckt im Pfad, damit die
// App ohne Codeänderung auskommt: Sie bekommt nur eine neue DATA_BASE_URL.
//
// oeticket verlangt, dass die Eventdaten nicht offen liegen (17.12.2026).
// UPSTREAM zeigt vorerst noch auf GitHub Pages. Sobald das Daten-Repo privat
// ist, zeigt es auf die privaten Dateien, und die App merkt davon nichts.

const DATEI = /^[a-z0-9_]+\.json$/;

export default {
  async fetch(request, env) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });

    const [, schluessel, datei] = new URL(request.url).pathname.split('/');
    if (schluessel !== env.SCHLUESSEL || !DATEI.test(datei ?? '')) {
      return new Response('Not found', { status: 404 });
    }

    const headers = env.GITHUB_TOKEN ? { Authorization: `token ${env.GITHUB_TOKEN}` } : {};
    // Zehn Minuten am Rand zwischenspeichern: Die Daten ändern sich alle 6 h.
    const antwort = await fetch(`${env.UPSTREAM}/${datei}`, {
      headers,
      cf: { cacheTtl: 600, cacheEverything: true },
    });
    if (!antwort.ok) return new Response('Not found', { status: antwort.status === 404 ? 404 : 502 });

    return new Response(antwort.body, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, max-age=600',
      },
    });
  },
};
