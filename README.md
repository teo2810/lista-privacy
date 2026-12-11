# Lista Privacy PWA

PWA local-first + E2EE per liste condivise.
Privacy first, offline, sync a delta cifrati via Cloudflare Worker.
Costo: 0 € (dominio + Cloudflare free + GitHub).

Stato: **base funzionante in locale, NON ancora deployata** (vedi checklist).

## Come funziona

- **Dati**: ogni lista vive in IndexedDB sul dispositivo (local-first, funziona offline). Lo stato locale non e' cifrato a riposo: il dispositivo e' considerato fidato.
- **Chiavi**: segreto di lista a 256 bit casuale (oppure PBKDF2-SHA256, 600k iterazioni, da passphrase + salt casuale). Da esso, con HKDF: chiave AES-GCM 256 (non esportabile) e *room id* a 128 bit. Il room id e' l'unico identificatore che il server vede.
- **Cifratura**: AES-GCM con IV casuale di 12 byte per messaggio; l'AAD e' il room id. Blob = `[versione 1][IV 12][ciphertext+tag]`.
- **Condivisione**: link `https://tuo-sito/#key=k1.<chiave>`. La chiave sta nel *fragment*: il browser non la invia mai al server (verificato dal test e2e sul traffico). Dopo l'import l'app la rimuove dalla barra indirizzi. Con passphrase il link contiene solo il salt (`#key=p1.<salt>`) e la passphrase si comunica a parte.
- **Sync a delta**: ogni modifica diventa un record `{id, campi:{valore, timestamp}}`; i record cambiati vengono cifrati in un blob e inviati al relay (`POST`); gli altri dispositivi scaricano i blob con `seq > cursore` (`GET ?since=N`), li decifrano e fanno il merge.
- **Merge deterministico**: last-write-wins *per campo* con orologio ibrido (HLC: tempo + contatore + id dispositivo, ordine totale) e tombstone per le cancellazioni. Commutativo, associativo e idempotente: dopo il sync i dispositivi convergono qualunque sia l'ordine.
- **Relay** (`worker/worker.js`): Worker + Durable Object con storage SQLite (piano Free). Salva solo blob opachi per room id, nessun timestamp/IP/log applicativo. Limiti: 64 KiB per blob, 2000 blob per room; la compattazione lato client (snapshot cifrato che sostituisce i blob vecchi) tiene lo spazio basso.
- **Offline**: service worker con precache della shell (id di build = hash dei file) e stale-while-revalidate sul solo same-origin; il relay non passa mai dalla cache.
- **UI**: DOM costruito con `textContent` (nessun `innerHTML` con dati utente) + CSP restrittiva in `public/_headers`.

## v6 · rifinitura (icone monoline, storico routine)

Riferimento icone: set monoline arrotondato (viewBox 24, tratto 1.9, `stroke-linecap/linejoin="round"`, `fill="none"`). Solo dati demo inventati.

- **Icone 100% SVG monoline** in `src/icons.js` (unico punto: `ICONS`, `icon()`, `SECTION_ICONS`). **Zero emoji** nell'interfaccia: liste (cestino, libro, stella, spunta, regalo, ombrellone, nota), routine (zaino, cronometro, posate, pillola, dente, campanella), tessere «Aggiungi», opzioni dei select, Impostazioni (lucchetto, link, persone, telefono, server, esporta/importa, cestino), stelline dei Premi. Le emoji salvate da v3-v5 nei record vengono mostrate con l'icona equivalente (`iconName`). Test unit + e2e: nessun carattere pittografico nel DOM, nelle opzioni e negli `aria-label`.
- **Intestazione**: in alto a sinistra l'icona della sezione attiva sul suo pastello (Oggi pesca #FFD3C2, Liste menta #C9EFE0, Calendario lilla #E4DDF8, Routine rosa #F8D4E4, Spese lime #E3EFC4, Impostazioni lilla #E4DDF8); stesso box 44×44 e stesse coordinate in tutte le schermate (verificato da e2e).
- **Barra in basso solo icone** (<700 px, 24 px centrate, nome in `aria-label`); da 700 px barra laterale con icona + etichetta.
- **Fix video Android/Chrome**: `-webkit-tap-highlight-color: transparent` su html/body e su tutti gli elementi interattivi, contorno di focus solo con `:focus-visible`. Il liquido non viene più tagliato ai lati: `edgesAt(p, from, to, lo, hi)` limita il rimbalzo (easeOutBack/molla) ai bordi del contenitore, così sulle voci estreme (Oggi, Spese) la goccia si schiaccia invece di uscire dal viewBox. Test e2e: campiona il path a ogni frame Oggi→Spese→Oggi (orizzontale e verticale) e confronta bbox con viewBox e contenitore.
- **Storico Routine**: ogni spunta (o timer arrivato a zero) registra un record `h_` nella stanza famiglia (`rid`, `ts` in ms, `by`), cifrato e sincronizzato come gli altri; togliere la spunta non cancella lo storico. La card mostra «Ultima: oggi 07:41 · 2 h fa» e, con un intervallo minimo (`gap`, ore, facoltativo 1-72 dal campo «Intervallo minimo (ore)» del Promemoria), «Prossima dalle 13:41» oppure «Pronta ora (dalle …)». Toccando la card si apre il pannello storico (dal più recente, con cestino per ogni voce e «‹ Tutte le routine»). Demo: Sciroppo ogni 6 h con due dosi, zaino fatto stamattina, denti ieri sera.
- **Calendario**: toccando un giorno compaiono gli eventi di quel giorno e il pulsante «Nuovo evento · 12 dic», che apre la stessa finestra «Aggiungi» (animazione liquida) su Evento con il giorno già scelto. Il ＋ in alto fa lo stesso sul giorno selezionato.
- **Rimosso** l'interruttore facoltativo delle previsioni del tempo (stato, Impostazioni, export/import, test); la vecchia preferenza salvata viene cancellata all'avvio. L'export JSON (in chiaro) conserva storico e intervalli perché sono record delle stanze.

## v5 · struttura fissa

Riferimento: mockup v5 (`mockup-v5.png` + note). Solo dati demo inventati.

- **Struttura fissa**: `.app` = CSS grid (intestazione `auto` / contenuto `1fr` / navigazione `auto`), container query sul `body`; nessuna altezza fissa del contenuto (se non ci sta, scorre solo l'area centrale). L'intestazione e la barra stanno fuori dal contenuto: non si spostano mai.
- **Intestazione identica ovunque** (h 64, padding 16): scudo 44 · titolo (unica parte che cambia) · **＋** 48 pesca · **⚙** 48 bianco. Nessuna freccia indietro: dentro una lista il ritorno è il pulsante «‹ Tutte le liste» nel contenuto (o la voce Liste). Il test e2e misura le stesse coordinate su Oggi, Liste, lista aperta, Calendario, Routine, Spese e Impostazioni a 390×844, 360×640 e 1024×768.
- **Navigazione a 5 voci dirette** Oggi · Liste · Calendario · Routine · Spese (niente «Altro»), icona sopra ed etichetta 12 px 800 sotto. Indicatore liquido (`src/liquid.js`) colorato per scheda: pesca #FFD3C2, menta #C9EFE0, lilla #E4DDF8, rosa #F8D4E4, lime #E3EFC4. Sotto i 700 px barra in basso con pillola orizzontale (20% della larghezza); da 700 px barra laterale verticale (230 px) con goccia verticale (`liquidPathV`, l'orientamento si legge dalla disposizione delle voci). In Impostazioni nessuna voce è attiva e la pillola sparisce. 750 ms, salto senza allungamento con `prefers-reduced-motion`.
- **Un solo ＋** (in alto a destra) apre la finestra «Aggiungi» con l'apertura liquida v4 (700 ms / chiusura 550 ms, la goccia parte dal ＋). Tipo preselezionato: Oggi e Liste → Voce lista (nella lista aperta), Premi → Missione (bambino scelto), Calendario → Evento (giorno e persona del filtro), Routine → Promemoria, Spese → Spesa, Impostazioni → Persona. Dentro la finestra restano Nuova lista, Unisciti con link o chiave (`#key=` e passphrase) e l'interruttore Timer con i minuti reali. Rimossi tutti gli altri «+» e pulsanti di aggiunta (riga Aggiungi della famiglia, scheda Nuova lista, Nuovo promemoria/timer, Nuova spesa/missione, «+» del Calendario). L'aggiunta rapida dentro una lista aperta resta, con l'icona di spunta.
- **Impostazioni = zona tecnica** (da ⚙, che si evidenzia in lilla): Privacy e condivisione (stato «Solo locale · Attivo» o stato della sync; «Link e chiave di condivisione» con link/chiave di ogni lista e della famiglia, copia, rimozione dal dispositivo e «Unisciti con link o chiave»), Famiglia e dispositivi (Persone con rimozione; Dispositivi con id locale e server di sync), Dati (**Esporta**/**Importa** JSON, dati demo), «Rimuovi i dati da questo telefono» (con conferma). Nessun badge o card tecnica nelle schermate quotidiane.
- **Adattivo**: <375 px (360×640, 320) tessere riassuntive in Oggi (numero + etichetta: «15 voci nelle liste», «2 eventi oggi», «€ 418 spesi a dicembre», «4 cose da fare»), hero compatta, nav 56 px; 390×844 dettagli completi senza scroll in tutte e 6 le schermate; ≥700 px (1024×768) barra laterale, hero a colonna da 260 px + card 2×2 fluide, Liste 3×2, Calendario/Spese a due colonne, Routine 2 colonne, Impostazioni in due colonne. Zero overflow orizzontale (verificato da e2e).
- **Demo**: 6 liste (Spesa, Compiti, Premi, To-do, Regali Lia, Gita al mare), 5 routine con righe tinte del colore della persona, spunta/▶ da 48 px e barra «Oggi · 1 di 5 fatte».
- **Esporta/Importa**: il file è un JSON locale **in chiaro (non cifrato)**: contiene le stanze con le loro chiavi, quindi va conservato con cura (resta sul dispositivo: nessun upload). All'import ogni stanza è accettata solo se il room id corrisponde al segreto; le stanze già presenti si uniscono con il merge LWW.
- Invariati: pastello, Nunito, colori persona, durate v4 (liquido 750, finestra 700/550, schermata 450, barra 550, spunta 400), percorsi relativi sotto `/lista-privacy/`, SW/offline, E2EE, modalità solo locale.

Screenshot: `npm run build && node scripts/screens.mjs <cartella>` (390×844, 360×640, 1024×768 sotto `/lista-privacy/`, con controllo 404, errori console e richieste esterne).

## Interfaccia v3 · organizzatore di famiglia (storico: in v5 la scheda tecnica e i badge di stato sono confluiti in Impostazioni)

Stile pastello adatto ai bambini (crema #FFF9F3, card bianche, angoli morbidi, testi grandi, tap target da 48 px), font Nunito incluso (OFL, `public/fonts/`).

- **Oggi**: data, voci aperte, eventi di oggi, promemoria, prossimo evento, membri della famiglia (badge = missioni da fare), card Liste / Calendario / Spese / Routine.
- **Liste**: schede Spesa, Compiti, Premi, To-do e un **«+» fisso** (48 px, fuori dalla fascia scorrevole, sempre visibile) per **Nuova lista** (tipo e passphrase facoltativa, oppure unisciti con link/chiave). Ogni lista è una stanza cifrata con la sua chiave; card «Condividi cifrata» con «Copia link».
- **Premi**: stelline per bambino, barra verso il premio (es. «Serata film»), missioni con spunta tonda da 48 px.
- **Calendario**: mese con puntini colorati per persona, filtro per persona, agenda del giorno e prossimi eventi.
- **Spese**: totale del mese, ripartizione per categoria, nuova spesa (importo > 0 e al massimo € 1.000.000,00: 0, negativi e importi oltre il limite sono rifiutati con un messaggio, niente tagli silenziosi). **Routine**: timer (locale) e promemoria giornalieri. (nella v3 c'era anche una scheda separata per membri, condivisione della famiglia, relay e dati demo: in v5 sono in Impostazioni).
- **Barra in basso** della v3 (Oggi · Liste · Calendario · Spese · una scheda tecnica, sostituita in v5 dalle 5 voci dirette) con **indicatore liquido** (`src/liquid.js`): pillola SVG dietro voci di uguale larghezza; il bordo anteriore parte subito, la coda resta indietro (goccia con strozzatura e gradiente dal vecchio al nuovo colore), poi recupera con un leggero rimbalzo, ~420 ms. Colore = dominante della schermata (Oggi #FFD3C2, Spesa #C9EFE0, Premi #FFE7A8, Calendario #E4DDF8, Compiti #FFE2C4, To-do #CFE0FA, Spese #DDEFC9, Routine #F8DCE6). Con `prefers-reduced-motion` salta senza allungarsi.

**Badge di stato** (in alto, identico in tutte le schermate): descrive dove stanno i dati adesso. «Solo locale» senza relay; con il relay «Sincronizzato» / «Sync…» / «Offline» / «Errore sync». Sotto i 360 px resta solo il lucchetto (testo per screen reader). La sfumatura crema sotto la barra in basso non blocca i tap. Persona e note di un evento compaiono una sola volta.

**Dati famiglia**: membri, eventi, spese e routine vivono in una stanza cifrata «famiglia» (stesso formato di record LWW, stesso sync a delta cifrati, condivisibile con `#key=` da Impostazioni). Id dei record con prefisso (`m_`, `e_`, `x_`, `r_`, `kid_`): non sono voci di lista. Le liste esistenti restano intatte (tipo assente = lista generica). I dati demo (`Impostazioni → Carica dati demo`) sono inventati e si aggiungono senza toccare i dati esistenti.

Screenshot/verifica sotto sottopercorso: `npm run build && node scripts/screens.mjs [cartella]` (serve `dist/` sotto `/lista-privacy/`, controlla 404, errori console, SW e manifest).

## Struttura

```
public/            index.html, style.css, manifest.json, sw.js, config.js, icone, _headers
src/               crypto.js, merge.js, sync.js, store.js, app.js, family.js, liquid.js, dom.js, icons.js (ES modules, zero dipendenze)
worker/            worker.js (relay) + wrangler.toml
scripts/           build.mjs (public+src -> dist, id build nel SW), serve.mjs, gen-icons.mjs, screens.mjs
tests/unit/        crypto, merge, sync (relay finto), IndexedDB (fake-indexeddb), famiglia + indicatore
tests/e2e/run.mjs  Worker reale (wrangler dev) + Chrome headless
```

## Comandi

```bash
npm install
npm test             # unit + e2e
npm run test:unit
npm run test:e2e     # serve Chrome (CHROME_PATH, default /opt/google/chrome/chrome) e scarica workerd via wrangler
npm run relay:dev    # relay locale su :8787
npm run serve        # build + app su http://localhost:8080
```

In locale: avvia `npm run relay:dev` e `npm run serve`, apri l'app, ⚙ → server di sync `http://127.0.0.1:8787`.

## Deploy (da fare a mano, NON eseguito)

Serve un account Cloudflare gratuito e `npx wrangler login` (oppure `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` con permessi *Workers Scripts: Edit* e *Cloudflare Pages: Edit*).

1. **Relay (Worker)**
   ```bash
   npx wrangler deploy -c worker/wrangler.toml
   ```
   Stampa l'URL `https://lista-privacy-relay.<account>.workers.dev`. La migrazione `new_sqlite_classes` crea il Durable Object (disponibile nel piano Free). Opzionale: dominio custom dal dashboard (*Workers → Settings → Domains & Routes*).
2. **Frontend (Pages)**
   - Metti l'URL del relay in `public/config.js` (`export const relay = '…'`) e committa.
   - *Da GitHub*: Cloudflare dashboard → Workers & Pages → Create → Pages → collega il repo; build command `npm run build`, output directory `dist`.
   - *Oppure a mano*: `npm run build && npx wrangler pages deploy dist --project-name lista-privacy`.
   - `public/_headers` imposta CSP, `Referrer-Policy: no-referrer`, ecc. Se usi un dominio per il relay diverso da `https:` generico, la CSP `connect-src` lo consente gia' (qualunque `https:`); puoi restringerla al tuo dominio.
3. Verifica: apri il sito su due dispositivi, crea una lista, condividi il link, prova offline → online.

## Checklist (stato reale)

### 1. Setup repo e struttura
- [x] Repo git
- [x] Struttura: `/public` (manifest, sw), `/src`, `/worker`
- [x] `package.json` (solo devDependencies: wrangler, playwright-core, fake-indexeddb; l'app non ha dipendenze runtime)

### 2. Frontend PWA base
- [x] `public/index.html` + JS (vanilla ES modules)
- [x] `public/manifest.json` (nome, icone 192/512 + svg, display standalone)
- [x] Service Worker (`public/sw.js`) per offline (testato e2e)
- [x] IndexedDB nativo per storage locale
- [x] Web Crypto: AES-GCM + HKDF da segreto casuale, PBKDF2 da passphrase

### 3. Sync cifrato (CRDT leggero, senza Yjs)
- [x] CRDT leggero: LWW per campo + HLC + tombstone (invece di Yjs; deciso per zero dipendenze)
- [x] Cifra i delta prima di inviarli (blob AES-GCM, IV casuale per messaggio)
- [x] Room ID = HKDF dal segreto condiviso (128 bit, irreversibile)
- [x] Compattazione snapshot per limitare la crescita (limite: snapshot < 48 KB, circa 300 voci)

### 4. Cloudflare Worker (relay)
- [x] Worker minimale: POST/GET blob cifrati su Durable Object SQLite (provato in locale con workerd)
- [x] `worker/wrangler.toml` pronto
- [ ] Deploy su Cloudflare (free) — non eseguito
- [ ] Collega dominio

### 5. Condivisione
- [x] Genera chiave lista (casuale o da passphrase)
- [x] Mostra link `#key=...` e chiave (copia)
- [ ] Mostra QR
- [x] Import chiave su altro device (link o chiave incollata)

### 6. Deploy e test
- [ ] Cloudflare Pages da GitHub — non eseguito (istruzioni sopra)
- [ ] Test installazione PWA su 2 device reali (provato solo con Chrome headless)
- [x] Verifica sync offline → online (e2e)

### 7. Prossimi passi (opzionali)
- [ ] Notifiche Web Push
- [x] Export/import: file JSON locale in chiaro (non cifrato); un eventuale export cifrato resta opzionale
- [x] UI liste (aggiungi/spunta/elimina)
- [ ] Ruoli read-only (chiave separata)

## Limiti noti

- Chi conosce il room id (cioe' chi ha la chiave) puo' scrivere sul relay; nessun rate limit per IP oltre ai limiti di dimensione/numero blob. Il relay vede room id, dimensione e momento di arrivo dei blob (metadati inevitabili).
- Nessuna rotazione chiave / revoca di un partecipante: chi ha il link ha accesso. Per revocare, crea una nuova lista.
- Una passphrase o una chiave errata apre una lista vuota diversa (il room id deriva dal segreto): l'app lo segnala con un avviso, per le liste aperte da un link/chiave, dopo aver contattato il relay.
- Con liste grandi (circa 500 voci, snapshot oltre 48 KB) la compattazione non scatta: il numero di blob sul relay cresce e, dopo circa 2000 modifiche, il relay risponde `413 room_full` (le modifiche restano sul dispositivo e ritentano, ma non si sincronizzano piu').
- Rinomina lista non ancora esposta in UI (il titolo e' gia' un campo sincronizzato).
- Lo stato locale in IndexedDB non e' cifrato a riposo.

## Note privacy
- Nessun dato in chiaro sul server; chiave mai inviata al Worker (fragment URL).
- Nessuna analytics, nessun servizio esterno, nessun cookie.
- Login Cloudflare/GitHub controllano solo codice e relay, non i contenuti.

## v4 (bozza)
- Animazioni più lente (MOTION in src/liquid.js, variabili --t-* in style.css): indicatore liquido 750 ms, finestra «Aggiungi» 700/550 ms, cambio schermata 450 ms, barra 550 ms, spunta missione 400 ms; prefers-reduced-motion le disattiva.
- Liste: griglia 2 colonne di schede grandi (icona, nome 22 px, conteggio, avatar con anello), ultima scheda «Nuova lista» (crea/unisciti).
- Oggi, Liste e Calendario senza scroll a 390x844 (verificato anche a larghezza 360 e 320, sempre con altezza 844). Su schermi più bassi di 844 px gli schermi possono scorrere.
- Finestra «Aggiungi» comune per tutti i «+» (con apertura liquida): Voce lista, Evento, Spesa, Missione, Promemoria, Persona (logica pura in buildAdd, src/family.js). «Nuova lista» e «Unisciti con link o chiave» sono modi della tessera «Voce lista» (link dentro la finestra, con passphrase come prima); il timer è un Promemoria con l'interruttore «Timer» (minuti + persona). Il campo rapido dentro una lista aperta resta un invio veloce (icona di spunta).
- Colore persona: Mamma #E89A78, Papà #7FA9DC, Lia #E0B53A, Nico #7FC496 (anelli, filtri Calendario, eventi tinti con pillola).
- Screenshot e misure: npm run build && node scripts/screens.mjs <cartella>.
