# Képkitakarás (Image Occlusion) v2.1.0 — LearnHarness Community Plugin

AI-vezérelt SVG képkitakarásos tanulókártya-bővítmény LearnHarness v0.7.0+ alkalmazáshoz, 0 külső runtime függőséggel és beépített FSRS-6 ütemezővel.

## Főbb funkciók
- **AI automatikus kitakarás (Vision):** beépített `propose_image_occlusion` chat-eszköz (támogatja a `show_image`, a `visual` subagent PDF-kivágások és a `Ctrl+V` chat-képek időrendi feloldását) és Stúdió szerkesztőbeli 1 kattintásos felirat-felismerés (térképek, műszaki rajzok, folyamatábrák), opcionális fókusz-utasítással, szerver-oldali megszakítással (`Mégse`) és 1 lépéses `Ctrl+Z` visszavonással.
- **Stabil-GUID Anki export (.zip):** 1 kattintásos Anki csomag export (paklinként vagy az összes paklira) 0 külső függőséggel (`anki-import.tsv` + 1× deduplikált `media/` képek + `README-ANKI.txt`), SVG maszk-átfedéssel, HTML-escape + MathJax támogatással és `io_<cardId>` stabil GUID azonosítókkal.
- **Interaktív chat-kártya:** élő előnézet a felismert maszkokkal, pakliválasztóval („+ Új pakli”), azonnali mentéssel, újragenerálással, elvetéssel és közvetlen Stúdió szerkesztés / gyakorlás átadással.
- **Maszkszerkesztő:** téglalap (`R`), sokszög (`P`), kijelölés/mozgatás/átméretezés (`V`), pásztázás (`H`), csoportosítás (`G` / `U`), visszavonás/újra (`Ctrl+Z` / `Ctrl+Y`), jegyzet mező.
- **Képbevitel:** vágólap (`Ctrl+V`), drag-and-drop és fájlválasztó (`PNG`, `JPEG`, `WebP`, `GIF`), kliensoldali `<= 2400px` átméretezéssel és opcionális automatikus AI felismeréssel beillesztéskor.
- **Kártyamódok:** „Mindet takar, egyet kérdez” (`hide-all-guess-one`) és „Egyet takar, egyet kérdez” (`hide-one-guess-one`).
- **FSRS-6 ismétlés és Gyakorló mód:** 4 fokozat (`1`–`4`) élő intervallum-előnézettel, `Space` felfedés, `T` minden maszk váltása, zoom/pan, és 0-mutációs gyakorló mód.
- **Adatbiztonság:** atomi JSON + atomi `.bak` fail-closed helyreállítás, magic-byte és bináris dimenzió-validáció, kép-referencia védelem, `<= 50` bounded proposal GC és szigorú fájlbiztonság (`0` közvetlen lokális fájlolvasás).

## Fejlesztés
```bash
npm run typecheck
npm run build
npm test
```

## Licenc
MIT (`LICENSE`). Az FSRS-6 ütemező `ts-fsrs@5.2.3` (MIT) alapján készült — lásd `FSRS-LICENSE.txt`.
