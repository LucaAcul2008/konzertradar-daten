/**
 * KonzertRadar — Künstlerindex
 *
 * Baut aus den gescrapten Konzerten eine Liste echter Künstlernamen und legt
 * sie als ../data/kuenstler.json ab. Die App sucht darin, statt im rohen
 * Konzertkatalog.
 *
 * Warum überhaupt: Das Feld `kuenstler` aus der Eventim-API ist der
 * Veranstaltungstitel, nicht der Künstler. Von 15.773 verschiedenen Werten
 * sind rund ein Drittel länger als 40 Zeichen ("Alexander Wurz & Die
 * Egerländer - 70 Jahre Egerländer - Die Jubiläumstour"), und die häufigsten
 * sind überhaupt keine Künstler ("Klavierkonzert" 220-mal, "House of Banksy
 * Stuttgart Zeitfensterticket" 144-mal). Eine Suche darin schlägt deshalb
 * "Weihnachten mit Wanda" vor, aber nicht Wanda.
 *
 * Warum MusicBrainz und nicht Deezer oder Spotify: Beide sind für diese App
 * rechtlich versperrt. Deezers Bedingungen (Abschnitt IV) erlauben die API
 * ausdrücklich nur "for a non-commercial purpose" und schließen jede direkte
 * oder indirekte Einnahme aus — die geplante oeticket-Partnerschaft ist genau
 * das. Spotify untersagt in IV.3.1.1, "compilations or databases of Spotify
 * Content" anzulegen, und nichts anderes wäre diese Datei. MusicBrainz steht
 * unter CC0 und darf ausdrücklich weiterverbreitet und kommerziell genutzt
 * werden.
 *
 * Warum hier und nicht in der App: MusicBrainz erlaubt eine Anfrage pro
 * Sekunde. Fünfzehntausend Namen bei jedem Nutzer nachzuschlagen ist
 * ausgeschlossen — einmal zentral nachgeschlagen und als fertige Datei
 * ausgeliefert dagegen kostet die App keinen einzigen Aufruf. Sie sucht
 * offline und ohne Wartezeit.
 *
 * Aufruf: node kuenstler_index.js   (nach scrape.js, die Daten müssen liegen)
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(__dirname, 'kuenstler_cache.json');
const WD_FEHLSCHLAG_FILE = path.join(__dirname, 'wikidata_schonfrist.json');
const OUT_FILE = path.join(DATA_DIR, 'kuenstler.json');

// MusicBrainz verlangt eine aussagekräftige Kennung mit Kontaktadresse —
// anonyme Anfragen werden gedrosselt oder gesperrt.
const USER_AGENT = 'KonzertRadar/2.0 ( konzertradar@gmail.com )';

// Pro Lauf gedeckelt, damit die Action nicht ausufert: bei 1,1 s pro Anfrage
// sind 700 Namen rund 13 Minuten. Der Cache wächst über die Läufe hinweg, der
// Rückstand ist nach wenigen Tagen abgearbeitet und danach fallen nur noch
// die paar neu angekündigten Künstler an.
const MAX_MB_PRO_LAUF = parseInt(process.env.MAX_MUSICBRAINZ || '700', 10);

// Zusaetzlicher Deckel in Minuten, und der wichtigere von beiden.
//
// Wie lange ein Name dauert, schwankt stark: gemessen zwischen 2,2 s und
// 6,6 s, je nachdem wieviel Last MusicBrainz gerade global abwirft. Eine feste
// Namenszahl trifft die Laufzeit deshalb nicht. Laeuft der Schritt stattdessen
// in das Zeitlimit der Action, wird er hart abgeschossen und schreibt die
// fertige kuenstler.json nicht mehr — mit eigenem Budget steigt er vorher
// geordnet aus.
const MAX_MINUTEN = parseFloat(process.env.MAX_MINUTEN || '14');

// Eigene Frist für das Nachtragen der Spotify-Kennungen über MusicBrainz.
//
// Muss reserviert sein: Die Namensauflösung hat einen vierstelligen
// Rückstand und schöpft das Gesamtbudget jedes Mal aus. Vier Minuten sind
// gut 200 Künstler je Lauf, bei vier Läufen am Tag also rund 800.
const SPOTIFY_MB_MINUTEN = parseFloat(process.env.SPOTIFY_MB_MINUTEN || '4');

// Ein Künstler kommt erst in die Datei, wenn MusicBrainz ihn kennt. Namen
// unterhalb dieser Konzertzahl werden gar nicht erst nachgeschlagen, solange
// noch bekanntere offen sind — die Reihenfolge macht den Rückstand nützlich,
// bevor er vollständig ist.
const MIN_KONZERTE = parseInt(process.env.MIN_KONZERTE || '1', 10);

// ─── Namensbereinigung ────────────────────────────────────────────────────────

// Veranstaltungsformate, die nie ein Künstler sind. Ohne diese Liste kämen
// "Klavierkonzert" und "Weihnachtskonzert" durch — MusicBrainz kennt beides
// als Werktitel und lieferte einen Treffer.
const KEIN_KUENSTLER = new RegExp(
  '(' +
    'bei kerzenschein|candlelight|musical|weihnachtskonzert|' +
    'neujahrskonzert|silvesterkonzert|advents?konzert|' +
    'zeitfensterticket|zeitfenster|führung|lesung|' +
    'hommage|klavierkonzert|orgelkonzert|kirchenkonzert|benefizkonzert|' +
    'sing.?along|mit.?sing|schlossbesichtigung' +
  ')',
  'i'
);

// Tribute-, Cover- und Mottoshows. Dasselbe Muster benutzt die App in
// kuenstler_matching.dart (_tributeMuster) — hier um die Formen erweitert,
// die in den Rohtiteln tatsächlich auftauchen.
//
// Entscheidend: Geprüft wird der VOLLE Titel, nicht der abgeschnittene Name.
// "Mamma Mia" für sich ist unauffällig und stand mit 182 Konzerten an der
// Spitze der Liste — erst der ganze Titel "Mamma Mia - The Ultimative Abba
// Night" verrät die Coverband. Genauso bei "One Night of Dire Straits -
// Tribute Show" und "Field Commander C. - The Songs of Leonard Cohen".
const TRIBUTE = new RegExp(
  '\\b(' +
    'tribute|tributo|coverband|cover band|revival|meets|' +
    'projekt|project|experience|forever band|' +
    'the music of|die musik von|musik von|the songs of|' +
    'performed by|performing|a celebration of|celebrating|' +
    'the best of|best of|the ultimative|die ultimative|' +
    'the .{2,20} story|zu gast' +
  ')\\b',
  'i'
);

// Dieselbe Regel wie in scrape.js (istZusatzpaket) — Ticketpakete sind
// Dubletten des eigentlichen Konzerts und tragen dessen Künstler im Titel.
const ZUSATZPAKET = new RegExp(
  '^\\s*(' +
    'premium[-\\w\\s]*|vip[-\\w\\s]*|gallery\\s*tickets?|gastroplus[-\\w\\s*]*|' +
    'hotel[-\\w\\s]*|meet\\s*&\\s*greet[-\\w\\s]*|suiten-?ticket[-\\w\\s]*|' +
    'komfort-?(ticket|upgrade)[-\\w\\s]*|logen?[-\\w\\s]*|business\\s*seat[-\\w\\s]*|' +
    '[-\\w\\s]*upgrade|[-\\w\\s]*ticket\\s*package|[-\\w\\s]*paket' +
  ')\\s*[-|]\\s+',
  'i'
);

// Bezeichnungen, die allein kein Künstler sind. "Schlager & Spaß mit Andy Borg"
// wurde zu "Schlager" gekürzt und traf die Band "Schläger!" (01.01.2027).
const NUR_GATTUNG = /^(konzert|open.?air|festival|gala|show|party|schlager)$/i;

/**
 * Schneidet aus dem Veranstaltungstitel den mutmaßlichen Künstlernamen.
 *
 * Über die Hälfte der Titel folgt dem Muster "Künstler - Tourtitel", der Teil
 * vor dem ersten " - " ist dann der Name. Gibt null zurück, wenn der Eintrag
 * erkennbar kein Künstler ist — dann spart der Lauf sich die Anfrage.
 */
function kandidat(roh) {
  let n = (roh || '').trim();
  if (!n) return null;

  // Beides am vollen Titel prüfen: Der abgeschnittene Name allein ist zu
  // wenig, der verräterische Teil steht fast immer hinter dem Bindestrich.
  if (ZUSATZPAKET.test(n)) return null;
  if (TRIBUTE.test(n)) return null;
  if (KEIN_KUENSTLER.test(n)) return null;

  // Hängen immer hinten dran und gehören nie zum Namen
  n = n.replace(/\s+support:.*$/i, '');
  n = n.replace(/\s+(feat\.?|featuring)\s+.*$/i, '');

  const name0 = n.split(/\s+[-–—]\s+/)[0].trim();

  let name = name0
    .replace(/\s*\([^)]*\)\s*$/g, '')            // "(Verlegt)", "(Zusatzshow)"
    .replace(/\s+(tour|live|open.?air)\s*20\d\d$/i, '')
    .replace(/\s+20\d\d$/, '')
    // "Ina Müller und Band" ist Ina Müller. MusicBrainz kennt die Begleitband
    // nicht als eigenen Eintrag, der Name fiel deshalb komplett durch.
    .replace(/\s+(und|and|&|mit)\s+(band|freunde|friends|gästen|gaesten)$/i, '')
    .trim();

  if (!name || name.length < 2) return null;
  if (NUR_GATTUNG.test(name)) return null;
  return name;
}

/**
 * Ausweichnamen, falls der volle Name nirgends bekannt ist.
 *
 * Doppel-Headliner und Begleitbands stehen mit "&" oder "und" im Titel:
 * "Pizzera & Jaus & folkshilfe" (18 Konzerte), "Clueso & SWR Big Band",
 * "Gitte Haenning & Band: Ich bin Stark" (15 Konzerte). Als Ganzes kennt die
 * niemand, der erste Teil dagegen schon.
 *
 * Deshalb von hinten kürzen statt am ersten "&" zu trennen: "Simon &
 * Garfunkel" und "dicht & ergreifend" heissen wirklich so und werden zuerst
 * am Stück versucht — erst wenn das nichts findet, wird gekürzt.
 */
function alternativen(name) {
  const teile = name.split(/\s+(?:&|und)\s+/i);
  const raus = [];
  // "Nockis Live" sind die Nockis. Nur als Ausweichname: "Wanted LIVE" heisst so.
  const ohneLive = name.replace(/\s+live$/i, '');
  if (ohneLive !== name) raus.push(ohneLive);
  for (let i = teile.length - 1; i >= 1; i--) {
    const kurz = teile.slice(0, i).join(' & ').trim();
    if (kurz.length >= 2 && kurz !== name) raus.push(kurz);
  }
  return raus.filter((n) => !NUR_GATTUNG.test(n)).slice(0, 3);
}

/**
 * Vergleichsform eines Namens.
 *
 * Achtung, sieht nach einem Fehler aus, ist aber Absicht: Hier wird "ä" zu
 * "a", während normalizeArtistName in der App "ä" zu "ae" macht. Die beiden
 * vergleichen gegen Verschiedenes — diese Fassung gegen MusicBrainz-
 * Schreibweisen, die der App gegen Konzerttitel. Angleichen würde die
 * Trefferquote hier senken.
 */
function normalisiere(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// ─── MusicBrainz ──────────────────────────────────────────────────────────────

/**
 * Schlägt einen Namen bei MusicBrainz nach.
 *
 * Rückgabe wie beim Geo-Cache in scrape.js: undefined = technischer Fehler
 * (nicht cachen, sonst brennt ein Ausfall den Namen dauerhaft als "unbekannt"
 * ein), null = kein Künstler dieses Namens, sonst der Datensatz.
 */
async function musicbrainz(name) {
  const q = encodeURIComponent(`artist:"${name.replace(/"/g, '')}"`);
  const url = `https://musicbrainz.org/ws/2/artist?query=${q}&fmt=json&limit=5`;

  // MusicBrainz wirft Last global ab: Messung am 7.9.2026 ergab 8 von 10
  // Antworten als 503, mit X-RateLimit-Zone "global" und Remaining 14 — es
  // liegt also nicht an unserer Rate, der Dienst schuetzt sich insgesamt.
  // Die 503 kommen in Millisekunden zurueck, Wiederholen kostet daher fast
  // nichts und hebt die Quote je Name deutlich.
  let j = null;
  for (let versuch = 0; versuch < 4; versuch++) {
    if (versuch > 0) await new Promise((r) => setTimeout(r, 400 * versuch));
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(10000),
      });
      if (res.status === 503 || res.status === 429) continue; // Lastabwurf
      if (!res.ok) return undefined;
      j = await res.json();
      break;
    } catch (_) {
      // Zeitueberschreitung oder Netzfehler — naechster Versuch
    }
  }
  if (j === null) return undefined;

  try {
    const treffer = j.artists || [];
    if (treffer.length === 0) return null;

    const gesucht = normalisiere(name);

    // Nur Namensgleichheit zählt, nicht der Score. Der trügt: bei "Wanda"
    // steht "Wanda Jackson" mit Score 100 vor der österreichischen Band mit 95.
    const passend = treffer.filter(
      (a) =>
        normalisiere(a.name) === gesucht ||
        (a.aliases || []).some((al) => normalisiere(al.name) === gesucht)
    );
    if (passend.length === 0) return null;

    // Bei gleichem Namen entscheidet das Land: Diese App zeigt Konzerte in
    // Österreich und Deutschland — der heimische Träger ist fast immer gemeint.
    const heim = (x) =>
      x.country === 'AT' ? 0 : x.country === 'DE' ? 1 : x.country === 'CH' ? 2 : 3;
    passend.sort((a, b) => heim(a) - heim(b) || (b.score || 0) - (a.score || 0));

    const a = passend[0];
    return {
      mbid: a.id,
      name: a.name,
      land: a.country || null,
      quelle: 'musicbrainz',
    };
  } catch (_) {
    return undefined;
  }
}

// ─── Wikidata: der schnelle Durchgang ─────────────────────────────────────────

// MusicBrainz beantwortet eine Anfrage pro Sekunde und damit einen Namen nach
// dem anderen — die 10.400 Kandidaten wären 6 bis 19 Stunden. Wikidata nimmt
// per SPARQL hundert Namen auf einmal und ist in gut zwei Minuten durch den
// ganzen Katalog. Ebenfalls CC0, also unter denselben Bedingungen nutzbar.
//
// Wikidata kennt weniger Künstler als MusicBrainz, vor allem im langen Ende.
// Deshalb nur der erste Durchgang: Was hier durchfällt, geht danach den
// langsamen Weg über MusicBrainz.
const WIKIDATA = 'https://query.wikidata.org/sparql';
const WD_PRO_STAPEL = parseInt(process.env.WD_STAPEL || '100', 10);

/**
 * Fragt einen Stapel Namen bei Wikidata ab.
 *
 * Gibt eine Map Name -> kanonische Schreibweise zurück; undefined bei einem
 * technischen Fehler, damit der Aufrufer den Stapel nicht als "nichts
 * gefunden" verbucht.
 */
async function wikidataStapel(namen) {
  // Die Label-Literale in Wikidata sind sprachmarkiert — ein Vergleich ohne
  // Sprachtag findet grundsätzlich nichts. "mul" ist der neuere Code für
  // sprachübergreifende Namen, den viele Bands inzwischen tragen.
  const werte = namen
    .flatMap((n) => ['de', 'en', 'mul'].map((t) => `"${n.replace(/["\\]/g, '')}"@${t}`))
    .join(' ');

  // Zwei Fälle, die beide zählen: Bands (eine Art musikalische Gruppe) und
  // Menschen mit einem Musikberuf. Ohne den zweiten fehlten alle Solisten —
  // Hubert von Goisern und Matthias Reim fielen im Test glatt durch.
  const query = `SELECT ?name ?item ?itemLabel WHERE {
  VALUES ?name { ${werte} }
  ?item rdfs:label|skos:altLabel ?name .
  { ?item wdt:P31/wdt:P279* wd:Q215380 }
  UNION
  { ?item wdt:P31 wd:Q5 ; wdt:P106 ?beruf .
    VALUES ?beruf { wd:Q639669 wd:Q177220 wd:Q36834 wd:Q488205 wd:Q753110 wd:Q855091 wd:Q486748 } }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en". }
}`;

  try {
    const res = await fetch(WIKIDATA, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/sparql-results+json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ query }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) return undefined;
    const j = await res.json();
    const treffer = new Map();
    for (const r of j.results.bindings) {
      const gesucht = r.name.value;
      if (!treffer.has(gesucht)) treffer.set(gesucht, r.itemLabel.value);
    }
    return treffer;
  } catch (_) {
    return undefined;
  }
}

/**
 * Fragt die Spotify-Kennungen (Wikidata P1902) zu einem Stapel Namen ab.
 *
 * ⚠️ **Warum das hier passiert und nicht auf dem Telefon.** „Auf Spotify
 * anhören" auf der Konzertseite suchte die Adresse bisher beim Antippen —
 * über MusicBrainz, mit zwei bis drei Anfragen hintereinander. MusicBrainz
 * wirft aber Last ab (gemessen am 10.09.2026: neun von zwölf Anfragen
 * gelangen, zwei hingen über sechs Sekunden). Bei drei Anfragen in Folge
 * bleibt davon wenig übrig — Luca beschrieb es als „funktioniert nur so zu
 * 50 %". Hier oben stört keine Wartezeit, und das Ergebnis gilt für alle.
 *
 * Nimmt dieselben Namen wie [wikidataStapel] und liefert Name -> Kennung.
 * undefined bei einem technischen Fehler, damit der Aufrufer den Stapel
 * nicht als „nichts gefunden" verbucht.
 */
async function spotifyStapel(namen) {
  const werte = namen
    .flatMap((n) => ['de', 'en', 'mul'].map((t) => `"${n.replace(/["\\]/g, '')}"@${t}`))
    .join(' ');

  // Dieselbe Künstlerbedingung wie bei der Namensauflösung: Ohne sie käme
  // zu „Wanda" auch die Wanda aus einem Film. P1902 allein reicht nicht.
  // P434 (MusicBrainz-Kennung) kommt mit, auch wenn P1902 fehlt.
  //
  // Sie ist der Schlüssel für den zweiten Anlauf: Wikidata kennt nur zu
  // gut jedem dritten Künstler eine Spotify-Kennung, MusicBrainz zu deutlich
  // mehr. Wer über Wikidata erkannt wurde, hatte aber bisher gar keine
  // MusicBrainz-Kennung im Cache — ohne sie liesse sich dort nicht nachfragen.
  const query = `SELECT ?name ?spotify ?mbid WHERE {
  VALUES ?name { ${werte} }
  ?item rdfs:label|skos:altLabel ?name .
  { ?item wdt:P31/wdt:P279* wd:Q215380 }
  UNION
  { ?item wdt:P31 wd:Q5 ; wdt:P106 ?beruf .
    VALUES ?beruf { wd:Q639669 wd:Q177220 wd:Q36834 wd:Q488205 wd:Q753110 wd:Q855091 wd:Q486748 } }
  OPTIONAL { ?item wdt:P1902 ?spotify }
  OPTIONAL { ?item wdt:P434 ?mbid }
}`;

  try {
    const res = await fetch(WIKIDATA, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/sparql-results+json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ query }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) return undefined;
    const j = await res.json();
    const treffer = new Map();
    for (const r of j.results.bindings) {
      const n = r.name.value;
      const vorher = treffer.get(n) || {};
      treffer.set(n, {
        spotify: vorher.spotify || (r.spotify ? r.spotify.value : null),
        mbid: vorher.mbid || (r.mbid ? r.mbid.value : null),
      });
    }
    return treffer;
  } catch (_) {
    return undefined;
  }
}

/**
 * Die Spotify-Adresse eines Künstlers aus MusicBrainz (url-rels).
 *
 * Der zweite Anlauf hinter Wikidata. Kostet eine Anfrage je Künstler und
 * damit eine Sekunde Mindestabstand — deshalb mit eigenem Zeitbudget und
 * über mehrere Läufe verteilt.
 *
 * undefined = technischer Fehler (nicht merken), null = nachgesehen, es gibt
 * keine, sonst die Kennung.
 */
async function spotifyAusMusicbrainz(mbid) {
  const url = `https://musicbrainz.org/ws/2/artist/${mbid}?inc=url-rels&fmt=json`;
  let j = null;
  for (let versuch = 0; versuch < 3; versuch++) {
    if (versuch > 0) await new Promise((r) => setTimeout(r, 400 * versuch));
    try {
      const res = await fetch(url, {
        // Zwölf Sekunden.
        //
        // MusicBrainz ist nicht nur unzuverlässig, sondern manchmal
        // schlicht langsam — gemessen brauchte eine Suche 24 Sekunden. So
        // lange zu warten klingt grosszügig, kostet aber Durchsatz: Mit 30
        // Sekunden Zeitlimit schaffte ein Lauf von 85 Minuten nur 333
        // Künstler. Der Median liegt bei gut einer Sekunde; wer nach zwölf
        // nicht geantwortet hat, kommt beim nächsten Lauf wieder dran.
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 503 || res.status === 429) continue;
      if (!res.ok) return undefined;
      j = await res.json();
      break;
    } catch (_) { /* naechster Versuch */ }
  }
  if (j === null) return undefined;

  try {
    for (const r of j.relations || []) {
      const u = r.url && r.url.resource;
      if (!u) continue;
      const m = u.match(/open\.spotify\.com\/artist\/([A-Za-z0-9]+)/);
      if (m) return m[1];
    }
    return null;
  } catch (_) {
    return undefined;
  }
}

// ─── Cache ────────────────────────────────────────────────────────────────────

let cache = {};

// Namen, die weder Wikidata noch MusicBrainz unter dieser Schreibweise kennen.
// Die Nockis stehen dort nur als "Nockalm Quintett". Der Konzerttitel zählt,
// weil die App gemerkte Namen damit vergleicht.
const VON_HAND = {
  nockis: { name: 'Nockis', land: 'AT', quelle: 'hand' },
};

/// Wann Wikidata einen Namen zuletzt nicht kannte (Schlüssel -> Zeitstempel).
///
/// Bewusst eine eigene Datei: Im Künstler-Cache stehen Ergebnisse, hier nur
/// eine Merkhilfe fürs Nachfragen. Vermischt wäre beides schwerer zu lesen und
/// ein Fehler in der einen Hälfte risse die andere mit.
let wdFehlschlag = {};

function ladeCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      console.log(`[Künstler] ${Object.keys(cache).length} Namen aus Cache geladen`);
    }
  } catch (e) {
    console.error('[Künstler] Cache-Ladefehler:', e.message);
  }
  try {
    if (fs.existsSync(WD_FEHLSCHLAG_FILE)) {
      wdFehlschlag = JSON.parse(fs.readFileSync(WD_FEHLSCHLAG_FILE, 'utf8'));
      console.log(
        `[Künstler] ${Object.keys(wdFehlschlag).length} Namen mit Wikidata-Schonfrist`
      );
    }
  } catch (e) {
    console.error('[Künstler] Schonfrist-Ladefehler:', e.message);
  }
}
/**
 * Der Treffer zu einem Eintrag — erst der volle Name, dann die Ausweichnamen.
 *
 * Gibt den Datensatz zurück, oder undefined wenn noch keiner der Namen einen
 * Treffer hatte.
 */
function trefferZu(schluessel, e) {
  if (cache[schluessel]) return cache[schluessel];
  for (const a of e.alt || []) {
    const t = cache[normalisiere(a)];
    if (t) return t;
  }
  return undefined;
}

function speichereCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 0));
  } catch (e) {
    console.error('[Künstler] Cache-Speicherfehler:', e.message);
  }
  try {
    fs.writeFileSync(WD_FEHLSCHLAG_FILE, JSON.stringify(wdFehlschlag, null, 0));
  } catch (e) {
    console.error('[Künstler] Schonfrist-Speicherfehler:', e.message);
  }
}

// ─── Lauf ─────────────────────────────────────────────────────────────────────

async function main() {
  // Das Zeitbudget gilt für den ganzen Lauf, beide Durchgänge zusammen —
  // sonst käme die Wikidata-Zeit oben drauf und der Schritt liefe doch ins
  // Zeitlimit der Action.
  const schluss = Date.now() + MAX_MINUTEN * 60 * 1000;

  ladeCache();
  for (const [s, e] of Object.entries(VON_HAND)) cache[s] = cache[s] || e;

  // Rohtitel einsammeln, dabei je Künstler ein Bild und die Konzertzahl merken
  const roh = new Map(); // kandidat -> { anzahl, bild }
  let konzerteGesamt = 0;

  for (const datei of ['eventim_de_full.json', 'oeticket_at_full.json', 'ticketcorner_ch_full.json']) {
    const p = path.join(DATA_DIR, datei);
    if (!fs.existsSync(p)) {
      console.warn(`[Künstler] ${datei} fehlt — übersprungen`);
      continue;
    }
    for (const k of JSON.parse(fs.readFileSync(p, 'utf8'))) {
      konzerteGesamt++;
      const kand = kandidat(k.kuenstler);
      if (!kand) continue;
      const schluessel = normalisiere(kand);
      if (!schluessel) continue;
      const e = roh.get(schluessel) ||
        { anzahl: 0, bild: null, roh: kand, alt: alternativen(kand), tage: new Set() };

      // Nach Tag und Ort zählen, nicht nach Zeilen.
      //
      // Eventim führt dasselbe Konzert unter mehreren Produkten: Provinz stand
      // fünfmal am 18. Juli 2027 in der Clam Burgarena — als "Caravan", als
      // "Burg Clam" und mit weiteren Zusätzen. Gezählt ergab das "5
      // angekündigte Konzerte", während die App danach genau einen Termin
      // anzeigte. Zwei Zahlen für dieselbe Sache, und beide sahen falsch aus.
      // Achtung: Set.add() gibt in JavaScript das Set zurück, nicht wie in
      // Dart einen Wahrheitswert. "if (set.add(x))" wäre deshalb immer wahr.
      // Nach Tag und ORT, nicht nach Halle: Dieselbe Bühne steht mal als
      // "Burg Clam", mal als "Clam Burgarena" in den Daten. Nach Halle
      // gezählt wären das zwei Konzerte, die App zeigt aber eines. Der
      // Scraper fasst an anderer Stelle genauso zusammen (dublettenKey).
      const tag = (k.datum || '').slice(0, 10);
      const wann = `${tag}|${(k.ort || '').toLowerCase()}`;
      if (!e.tage.has(wann)) {
        e.tage.add(wann);
        e.anzahl++;
      }

      // Das Bild aus dem Konzertdatensatz — Eventim und oeticket liefern es
      // ohnehin mit. Ein fremder Bilderdienst erübrigt sich damit, und die
      // Rechtefrage stellt sich nicht neu.
      if (!e.bild && k.imageUrl) e.bild = k.imageUrl;
      roh.set(schluessel, e);
    }
  }

  console.log(
    `[Künstler] ${konzerteGesamt} Konzerte -> ${roh.size} Namenskandidaten`
  );

  // ── Erster Durchgang: Wikidata, stapelweise ──────────────────────────────
  //
  // Läuft bei jedem Mal über alle noch offenen Namen. Fehltreffer werden
  // absichtlich NICHT als "kein Künstler" gemerkt: Wikidata kennt das lange
  // Ende schlecht, MusicBrainz soll sie danach trotzdem noch bekommen. Der
  // ganze Durchgang kostet nur gut zwei Minuten, ein Cache dafür lohnt nicht.
  // Namen, die Wikidata schon einmal nicht kannte, kommen erst nach einer
  // Schonfrist wieder dran.
  //
  // Gemessen am 8.9.2026: Von 7403 erneut gefragten Namen kam genau EINER neu
  // dazu. Wikidata kennt das lange Ende schlicht nicht, und die Abfrage kostet
  // jedes Mal mehrere Minuten aus dem Zeitbudget — Minuten, die MusicBrainz
  // fehlen, wo die Trefferquote bei über 50 Prozent liegt. Ganz aufgeben will
  // man sie nicht: Wikidata wächst, nur eben nicht im Sechs-Stunden-Takt.
  const WD_SCHONFRIST_TAGE = parseFloat(process.env.WD_SCHONFRIST || '30');
  const jetzt = Date.now();
  const schonfrist = WD_SCHONFRIST_TAGE * 24 * 60 * 60 * 1000;

  const wdOffen = [...roh.entries()]
    .filter(([s, e]) => {
      if (cache[s] !== undefined || trefferZu(s, e)) return false;
      if (e.anzahl < MIN_KONZERTE) return false;
      const zuletzt = wdFehlschlag[s];
      return zuletzt === undefined || jetzt - zuletzt > schonfrist;
    })
    .sort((a, b) => b[1].anzahl - a[1].anzahl);

  if (wdOffen.length > 0) {
    console.log(`[Künstler] Wikidata: ${wdOffen.length} Namen in Stapeln zu ${WD_PRO_STAPEL}`);
    let wdGefunden = 0;
    let wdFehler = 0;

    for (let i = 0; i < wdOffen.length; i += WD_PRO_STAPEL) {
      if (Date.now() > schluss) {
        console.log('[Künstler] Wikidata: Zeitbudget erreicht, Rest beim nächsten Lauf');
        break;
      }
      const teil = wdOffen.slice(i, i + WD_PRO_STAPEL);

      // Ausweichnamen kommen mit in denselben Stapel — bei Wikidata kostet ein
      // Name mehr in der Anfrage praktisch nichts, eine zweite Runde dagegen
      // schon.
      const zuFragen = [];
      for (const [, e] of teil) {
        zuFragen.push(e.roh);
        for (const a of e.alt || []) zuFragen.push(a);
      }
      const treffer = await wikidataStapel([...new Set(zuFragen)]);

      if (treffer === undefined) {
        // Technischer Fehler: Stapel überspringen, nicht als "nichts" werten
        if (++wdFehler >= 5) {
          console.warn('[Künstler] Wikidata antwortet nicht — Durchgang abgebrochen');
          break;
        }
        continue;
      }
      wdFehler = 0;

      for (const [schluessel, e] of teil) {
        const voll = treffer.get(e.roh);
        if (voll) {
          cache[schluessel] = { name: voll, land: null, quelle: 'wikidata' };
          wdGefunden++;
          continue;
        }
        // Kein Treffer auf den vollen Namen — die Ausweichnamen probieren
        let ersatz = null;
        for (const a of e.alt || []) {
          const t = treffer.get(a);
          if (t) { ersatz = [a, t]; break; }
        }
        if (!ersatz) {
          // Wikidata kennt ihn nicht. Datum merken, damit der nächste Lauf
          // ihn nicht sofort wieder fragt — MusicBrainz bekommt ihn ohnehin.
          wdFehlschlag[schluessel] = Date.now();
          continue;
        }
        cache[normalisiere(ersatz[0])] =
          { name: ersatz[1], land: null, quelle: 'wikidata' };
        wdGefunden++;
      }

      if ((i / WD_PRO_STAPEL) % 10 === 9) {
        console.log(`[Künstler] Wikidata ${i + teil.length}/${wdOffen.length}, ${wdGefunden} erkannt`);
      }
    }

    console.log(`[Künstler] Wikidata: ${wdGefunden} Künstler erkannt`);
    // Auch sichern, wenn nichts gefunden wurde: Gerade dann sind die
    // Fehlschlag-Vermerke entstanden, und ohne sie fragt der nächste Lauf
    // dieselben aussichtslosen Namen wieder.
    speichereCache();
  }

  // ── Spotify-Kennungen, erster Anlauf: Wikidata ──────────────────────────
  //
  // Läuft über die bereits bestätigten Künstler, nicht über die offenen
  // Namen: Die Kennung hängt am erkannten Künstler, nicht am Rohtitel.
  //
  // Ein Stapel zu 100 Namen kostet rund eine halbe Sekunde — der ganze
  // Katalog ist in etwa einer halben Minute durch. Deshalb steht hier kein
  // eigenes Zeitbudget, nur die gemeinsame Frist.
  //
  // `spotify: null` heisst „gefragt, Wikidata kennt keine". Ohne diesen
  // Vermerk fragte jeder Lauf dieselben aussichtslosen Namen wieder.
  const spotifyOffen = [...new Set(
    [...roh.entries()]
      .map(([schluessel, e]) => trefferZu(schluessel, e))
      .filter((t) => t && t.spotify === undefined)
      .map((t) => t.name)
  )];

  if (spotifyOffen.length > 0) {
    console.log(`[Künstler] Spotify: ${spotifyOffen.length} Namen offen`);
    let spGefunden = 0;
    let spFehler = 0;

    for (let i = 0; i < spotifyOffen.length; i += WD_PRO_STAPEL) {
      if (Date.now() > schluss) {
        console.log('[Künstler] Spotify: Zeitbudget erreicht, Rest beim nächsten Lauf');
        break;
      }
      const teil = spotifyOffen.slice(i, i + WD_PRO_STAPEL);
      const treffer = await spotifyStapel(teil);

      if (treffer === undefined) {
        if (++spFehler >= 5) {
          console.warn('[Künstler] Spotify: Wikidata antwortet nicht — abgebrochen');
          break;
        }
        continue;
      }
      spFehler = 0;

      // Der Cache ist nach Rohtitel geschlüsselt, die Antwort nach
      // kanonischem Namen — deshalb über alle Einträge mit diesem Namen.
      for (const eintrag of Object.values(cache)) {
        if (!eintrag || eintrag.spotify !== undefined) continue;
        if (!teil.includes(eintrag.name)) continue;
        const t = treffer.get(eintrag.name);
        if (!t) { eintrag.spotify = null; continue; }
        eintrag.spotify = t.spotify || null;
        // Die MusicBrainz-Kennung nur ergänzen, nie überschreiben.
        if (!eintrag.mbid && t.mbid) eintrag.mbid = t.mbid;
        if (t.spotify) spGefunden++;
      }
    }

    console.log(`[Künstler] Spotify: ${spGefunden} Kennungen gefunden`);
    speichereCache();
  }


  // ── Spotify-Kennungen, zweiter Anlauf: MusicBrainz ──────────────────────
  //
  // Wikidata kennt nur zu gut jedem dritten Künstler eine Spotify-Kennung.
  // Eine Stichprobe von 40 Künstlern über MusicBrainz ergab dagegen 24
  // Treffer — die beiden Quellen ergänzen einander (die Kastelruther Spatzen
  // stehen nur bei Wikidata, Hubert von Goisern bei keiner von beiden).
  //
  // Eigenes Zeitbudget, und **vor** der Namensauflösung: Sonst käme dieser
  // Durchgang nie dran. Der Rückstand offener Namen ist vierstellig, und die
  // Namensauflösung schöpft die Frist jedes Mal voll aus.
  const spMbSchluss = Math.min(schluss, Date.now() + SPOTIFY_MB_MINUTEN * 60 * 1000);
  // Auch die ohne MusicBrainz-Kennung.
  //
  // Wer über Wikidata erkannt wurde, hat oft keine — Wikidata führt P434
  // längst nicht überall. Chris Steger und Glueboys stehen genau so im
  // Speicher, und bei Chris Steger ist bei MusicBrainz sehr wohl ein
  // Spotify-Profil hinterlegt. Ohne diesen Zusatz wären 350 Künstler
  // dauerhaft aussen vor gewesen. Sie kosten eine Anfrage mehr: erst den
  // Namen nachschlagen, dann die Adressen.
  // ⚠️ **Nach Konzertzahl, nicht nach Aufwand.**
  //
  // Erst standen die mit MusicBrainz-Kennung vorn, weil sie halb so teuer
  // sind. Das war falsch herum: Wer keine Kennung hat, wurde über Wikidata
  // erkannt — und genau diese Künstler landeten damit ganz hinten. Chris
  // Steger (15 Konzerte) und Glueboys (12) kamen nach 85 Minuten Lauf noch
  // immer nicht an die Reihe, obwohl MusicBrainz zu Chris Steger sehr wohl
  // ein Profil führt. Angetippt wird, wer viele Konzerte hat; also kommt
  // der zuerst dran, koste er eine Anfrage mehr.
  const spMbOffen = [];
  const spGesehen = new Set();
  for (const [schluessel, e] of [...roh.entries()].sort((a, b) => b[1].anzahl - a[1].anzahl)) {
    const treffer = trefferZu(schluessel, e);
    if (!treffer || treffer.spotify !== null || treffer.spotifyMbGefragt) continue;
    if (spGesehen.has(treffer.name)) continue;
    spGesehen.add(treffer.name);
    spMbOffen.push(treffer);
  }

  if (spMbOffen.length > 0 && Date.now() < spMbSchluss) {
    console.log(`[Künstler] Spotify über MusicBrainz: ${spMbOffen.length} offen`);
    let mbGefunden = 0;
    let mbFehler = 0;
    let seitLetzterSicherung = 0;

    for (const eintrag of spMbOffen) {
      if (Date.now() > spMbSchluss) {
        console.log('[Künstler] Spotify/MusicBrainz: Zeitbudget erreicht');
        break;
      }
      // Kennung fehlt? Erst den Künstler suchen.
      if (!eintrag.mbid) {
        await new Promise((r) => setTimeout(r, 1100));
        const gefunden = await musicbrainz(eintrag.name);
        if (gefunden === undefined) {
          if (++mbFehler >= 8) {
            console.warn('[Künstler] Spotify/MusicBrainz: zu viele Fehler — abgebrochen');
            break;
          }
          continue;
        }
        if (gefunden === null) {
          // MusicBrainz kennt den Namen nicht — dann gibt es dort auch
          // keine Adresse. Nicht wieder fragen.
          eintrag.spotifyMbGefragt = true;
          mbFehler = 0;
          continue;
        }
        eintrag.mbid = gefunden.mbid;
        if (!eintrag.land && gefunden.land) eintrag.land = gefunden.land;
      }

      await new Promise((r) => setTimeout(r, 1100)); // 1 Anfrage/Sekunde
      const id = await spotifyAusMusicbrainz(eintrag.mbid);
      if (id === undefined) {
        if (++mbFehler >= 8) {
          console.warn('[Künstler] Spotify/MusicBrainz: zu viele Fehler — abgebrochen');
          break;
        }
        continue;
      }
      mbFehler = 0;
      // Gefragt haben wir so oder so — sonst fragt der nächste Lauf wieder.
      eintrag.spotifyMbGefragt = true;
      if (id) {
        eintrag.spotify = id;
        mbGefunden++;
      }

      // Zwischendurch sichern.
      //
      // Dieser Durchgang läuft minutenlang, und der Job hat ein hartes
      // Zeitlimit. Würde erst am Ende geschrieben, ginge bei einem Abbruch
      // die ganze Arbeit verloren — und beim nächsten Lauf begänne dieselbe
      // Sekundenzählerei von vorn.
      if (++seitLetzterSicherung >= 25) {
        seitLetzterSicherung = 0;
        speichereCache();
      }
    }

    console.log(`[Künstler] Spotify über MusicBrainz: ${mbGefunden} Kennungen gefunden`);
    speichereCache();
  }

  // ── Zweiter Durchgang: MusicBrainz, Name für Name ────────────────────────
  //
  // Offene Namen nach Konzertzahl: die bekanntesten zuerst, damit die Datei
  // schon nach dem ersten Lauf brauchbar ist.
  const offen = [...roh.entries()]
    .filter(([s, e]) => cache[s] === undefined && !trefferZu(s, e) && e.anzahl >= MIN_KONZERTE)
    .sort((a, b) => b[1].anzahl - a[1].anzahl)
    .slice(0, MAX_MB_PRO_LAUF);

  console.log(`[Künstler] MusicBrainz: ${offen.length} weitere Namen`);

  let gefunden = 0;
  let fehlerInFolge = 0;
  let seitLetzterSicherung = 0;
  let versucht = 0;
  for (const [schluessel, e] of offen) {
    if (Date.now() > schluss) {
      console.log(
        `[Künstler] Zeitbudget von ${MAX_MINUTEN} min erreicht — ` +
        `${versucht} von ${offen.length} versucht, Rest beim nächsten Lauf`
      );
      break;
    }
    await new Promise((r) => setTimeout(r, 1100)); // MusicBrainz: 1 Anfrage/s

    // Fortschritt ins Log: Ohne das sieht man im Action-Protokoll eine
    // Viertelstunde lang gar nichts und weiss nicht, ob der Schritt arbeitet
    // oder haengt.
    if (++versucht % 50 === 0) {
      console.log(
        `[Künstler] ${versucht}/${offen.length} versucht, ${gefunden} bestätigt`
      );
    }

    const mb = await musicbrainz(e.roh);
    if (mb === undefined) {
      // Grosszuegiger als beim Geo-Cache: Dort heisst ein Fehler, dass
      // Nominatim streikt. Hier sind vereinzelte Fehlschlaege der Normalfall
      // (globaler Lastabwurf), erst eine lange Serie bedeutet einen Ausfall.
      if (++fehlerInFolge >= 40) {
        console.warn('[Künstler] Abbruch — MusicBrainz antwortet dauerhaft nicht');
        break;
      }
      continue;
    }
    fehlerInFolge = 0;
    cache[schluessel] = mb; // null merken = kein Künstler dieses Namens
    if (mb) gefunden++;

    // Zwischendurch sichern. Erst am Ende zu schreiben hiesse: Läuft der
    // Schritt ins Zeitlimit der Action, ist die Arbeit von einer
    // Viertelstunde verloren und der nächste Lauf fängt wieder von vorn an.
    if (++seitLetzterSicherung >= 25) {
      speichereCache();
      seitLetzterSicherung = 0;
    }
  }
  if (offen.length > 0) speichereCache();

  // Datei bauen: nur bestätigte Künstler, mit kanonischer Schreibweise.
  //
  // Zusammengefasst wird über den kanonischen Namen, nicht über den Rohtitel:
  // "Ina Müller und Band", "Ina Müller - Die 6.0 Tour" und "Ina Müller" sind
  // derselbe Mensch und müssen als ein Eintrag mit der Summe ihrer Konzerte
  // erscheinen, sonst steht sie dreimal in der Liste.
  const zusammen = new Map();
  for (const [schluessel, e] of roh) {
    const treffer = trefferZu(schluessel, e);
    if (!treffer) continue; // unbekannt oder noch nicht nachgeschlagen

    const key = normalisiere(treffer.name);
    const vorhanden = zusammen.get(key);
    if (vorhanden) {
      vorhanden.k += e.anzahl;
      if (!vorhanden.b && e.bild) vorhanden.b = e.bild;
      if (!vorhanden.l && treffer.land) vorhanden.l = treffer.land;
      if (!vorhanden.s && treffer.spotify) vorhanden.s = treffer.spotify;
    } else {
      // Die MusicBrainz-ID steht bewusst NICHT in der ausgelieferten Datei:
      // Die App braucht sie nicht, und 36 Zeichen mal mehrere tausend Künstler
      // sind gut 200 kB, die jedes Gerät sonst mitlädt. Im Cache hier im Repo
      // bleibt sie erhalten, falls sie später gebraucht wird.
      //
      // Die Spotify-Kennung dagegen schon: 22 Zeichen, und nur gut die
      // Hälfte der Künstler hat eine — rund 40 kB auf eine Datei von 345.
      // Dafür muss die App beim Antippen von „Auf Spotify anhören" gar
      // nichts mehr nachschlagen. Das ist der Unterschied zwischen einem
      // Link, der beim Künstler landet, und einem, der auf der Suchseite
      // endet, weil MusicBrainz gerade Last abwirft.
      zusammen.set(key, {
        n: treffer.name,      // kanonische Schreibweise der Quelle
        k: e.anzahl,          // angekündigte Konzerte
        b: e.bild || undefined,
        l: treffer.land || undefined,
        s: treffer.spotify || undefined,
      });
    }
  }

  const liste = [...zusammen.values()];
  liste.sort((a, b) => b.k - a.k || a.n.localeCompare(b.n));

  const ausgabe = {
    aktualisiert: new Date().toISOString(),
    // Beide Quellen nennen, nicht nur eine: Der Grossteil der Namen kommt
    // inzwischen aus dem schnellen Wikidata-Durchgang, nicht aus MusicBrainz.
    quelle: 'Wikidata und MusicBrainz (CC0)',
    anzahl: liste.length,
    kuenstler: liste,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(ausgabe));

  const kb = Math.round(fs.statSync(OUT_FILE).size / 1024);
  console.log(
    `[Künstler] ${gefunden} neu bestätigt | ${liste.length} in kuenstler.json (${kb} kB) | ` +
    `${Object.keys(cache).length} im Cache`
  );
}

if (require.main === module) main();

module.exports = { kandidat, alternativen };
