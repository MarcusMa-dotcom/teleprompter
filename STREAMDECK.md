# Stream Deck einrichten

Mit einem Elgato Stream Deck lässt sich der Teleprompter per Tastendruck bedienen —
Start, Pause, Tempo, Reset. **Ohne Zusatz-Plugin** und **ohne dass das Controller-Fenster
im Vordergrund sein muss**.

Voraussetzung: Der Teleprompter läuft bereits (siehe [INSTALLATION.md](INSTALLATION.md)).

---

## Wie es funktioniert

Der Server nimmt Befehle nicht nur von der Controller-Seite entgegen, sondern auch als
schlichte Web-Adresse. Ein Aufruf von

```
http://192.168.1.42:8080/api/control/start
```

startet den Prompter — egal woher der Aufruf kommt. Das Stream Deck kann genau das mit
seiner eingebauten Aktion **Website** erledigen, wenn man dort *Access in background*
ankreuzt: Dann wird die Adresse still aufgerufen, ohne dass ein Browserfenster aufgeht.

Der große Vorteil gegenüber Tastenkürzeln: Es ist völlig egal, welches Fenster gerade
aktiv ist. Der Bedienrechner kann sogar währenddessen etwas ganz anderes tun.

> **Die Adresse `192.168.1.42:8080` in dieser Anleitung ist ein Beispiel.** Setze überall
> die Adresse ein, die dein Controller unter *Display URL* anzeigt — also den Wert aus
> `PUBLIC_HOST` und `PORT` deiner `.env`.

---

## Vorbereitung: Adresse prüfen

Bevor du am Stream Deck etwas einrichtest, teste die Steuerung einmal im Browser. Ruf am
Bedienrechner diese Adresse auf:

```
http://192.168.1.42:8080/api/control/status
```

Es muss eine Zeile wie diese erscheinen:

```json
{"ok":true,"command":"status","isPlaying":false,"isPaused":false,"speed":150,"fontSize":48,"onAir":false,"displays":1}
```

Kommt stattdessen ein Verbindungsfehler, stimmt die Adresse nicht oder der Server läuft
nicht. Erst weitermachen, wenn diese Zeile erscheint — sonst suchst du den Fehler später
in der Stream-Deck-Konfiguration, wo er nicht ist.

---

## Eine Taste anlegen

Für **jede** Taste immer derselbe Ablauf:

1. Stream-Deck-Software öffnen
2. Rechts in der Liste **System** aufklappen
3. Die Aktion **Website** auf eine freie Taste ziehen
4. Unten rechts ausfüllen:
   - **Title:** die Beschriftung, z. B. `START`
   - **URL:** die Adresse aus der Tabelle unten
   - **Access in background:** **ankreuzen** ← ohne das öffnet sich jedes Mal ein Browser

Fertig. Die Taste wirkt sofort, gespeichert wird automatisch.

---

## Die Tastenbelegung

### Grundfunktionen

| Beschriftung | URL | Wirkung |
|---|---|---|
| `START` | `http://192.168.1.42:8080/api/control/start` | Startet den Textlauf, schaltet ON AIR ein |
| `PAUSE` | `http://192.168.1.42:8080/api/control/pause` | Hält an der aktuellen Stelle |
| `PLAY/PAUSE` | `http://192.168.1.42:8080/api/control/toggle` | Beides auf einer Taste — läuft er, hält er; hält er, läuft er |
| `RESET` | `http://192.168.1.42:8080/api/control/reset` | Zurück an den Anfang, Zeit auf null |

Für die meisten Setups reicht **PLAY/PAUSE** und **RESET** — zwei Tasten.

### Tempo

| Beschriftung | URL | Wirkung |
|---|---|---|
| `SPEED +` | `…/api/control/speed?delta=10` | 10 Wörter/Minute schneller |
| `SPEED −` | `…/api/control/speed?delta=-10` | 10 Wörter/Minute langsamer |
| `TEMPO 150` | `…/api/control/speed?value=150` | Setzt fest auf 150 — die Rückkehr zum Normaltempo |
| `STOPP` | `…/api/control/speed?value=0` | Text steht still, ohne die Position zu verlieren |
| `RÜCKLAUF` | `…/api/control/speed?value=-200` | Läuft rückwärts |

`delta` verschiebt relativ, `value` setzt absolut. Der erlaubte Bereich ist −600 bis
+600; höhere Zahlen werden automatisch auf die Grenze gesetzt, es gibt keinen Fehler.

> **Tempo-Tasten praktisch belegen:** `SPEED +` und `SPEED −` mit `delta=10` für die
> Feinkorrektur während der Sendung, dazu eine Taste `TEMPO 150` als Rücksetzpunkt, wenn
> man sich verklickt hat.

### Schriftgröße

| Beschriftung | URL |
|---|---|
| `SCHRIFT +` | `…/api/control/fontsize?delta=4` |
| `SCHRIFT −` | `…/api/control/fontsize?delta=-4` |

Erlaubt sind 16 bis 200. Die Schriftgröße wirkt auf alle Displays gemeinsam und
verändert die Zeilenumbrüche — mitten in der Sendung also besser nicht.

### Sonstiges

| Beschriftung | URL | Wirkung |
|---|---|---|
| `ON AIR` | `…/api/control/onair?value=on` | Rote Anzeige auf allen Displays einschalten |
| `OFF AIR` | `…/api/control/onair?value=off` | Wieder aus |
| `RELOAD` | `…/api/control/reload` | Alle Displays neu laden — der Notausgang, wenn eines hängt |

---

## Mehrere Befehle auf einer Taste

Für einen sauberen Sendungsstart lassen sich Befehle verketten: **Multi Action** aus der
Stream-Deck-Liste auf eine Taste ziehen und mehrere *Website*-Aktionen hineinziehen.

Beispiel für eine Taste `SENDUNG`:

1. `…/api/control/reset` — an den Anfang
2. *Delay* 500 ms (aus der System-Liste)
3. `…/api/control/speed?value=150` — Normaltempo
4. `…/api/control/start` — los

Die kurze Verzögerung gibt den Displays Zeit, den Reset zu verarbeiten, bevor der Start
kommt.

---

## Mit Passwort

Ist in der `.env` ein `CONTROL_TOKEN` gesetzt, muss es an **jede** URL angehängt werden:

```
http://192.168.1.42:8080/api/control/start?token=DEIN_TOKEN
```

Bei URLs, die schon ein `?` enthalten, wird das Token mit `&` angehängt:

```
http://192.168.1.42:8080/api/control/speed?delta=10&token=DEIN_TOKEN
```

Ohne gültiges Token antwortet der Server mit `403` und tut nichts.

> **Wann braucht man das?** Ohne Token kann jeder im selben Netzwerk den Prompter
> steuern. Im abgeschotteten Studionetz ist das unkritisch — die Controller-Seite ist
> ebenso offen. In einem gemeinsam genutzten oder öffentlichen Netz sollte ein Token
> gesetzt sein.

---

## Alternative: Tastenkürzel

Falls das Stream Deck den Bedienrechner gar nicht erreichen kann, gibt es noch den Weg
über Tastenkürzel. Die Controller-Seite kennt drei:

| Taste | Wirkung |
|---|---|
| `K` | Pause / Weiter |
| `J` | 1 Wort/Minute langsamer |
| `L` | 1 Wort/Minute schneller |

Im Stream Deck dafür die Aktion **System → Hotkey** verwenden.

**Der Haken dabei:** Diese Tastenkürzel wirken nur, wenn das Controller-Fenster gerade im
Vordergrund ist. Klickt jemand vorher in ein anderes Programm, passiert nichts. Für den
Live-Betrieb ist der URL-Weg oben deshalb deutlich verlässlicher.

---

## Wenn eine Taste nicht wirkt

**Es öffnet sich ein Browserfenster bei jedem Druck**
*Access in background* ist nicht angekreuzt.

**Gar keine Reaktion**
Dieselbe URL im Browser des Bedienrechners aufrufen. Kommt dort die `{"ok":true…}`-Zeile,
liegt es am Stream Deck; kommt ein Fehler, liegt es an Adresse oder Netzwerk.

**Es geht vom Bedienrechner, aber nicht vom Stream-Deck-Rechner**
Beide müssen im selben Netz sein. Prüfen mit:

```sh
curl http://192.168.1.42:8080/api/control/status
```

**`403 Invalid or missing token`**
In der `.env` ist ein `CONTROL_TOKEN` gesetzt, das an der URL fehlt oder falsch ist.

**`404 Unknown command`**
Tippfehler in der URL. Die Befehle heißen exakt: `start`, `pause`, `toggle`, `reset`,
`speed`, `fontsize`, `onair`, `reload`, `status`.

---

## Alle Befehle auf einen Blick

```
/api/control/start                  starten
/api/control/pause                  anhalten
/api/control/toggle                 umschalten
/api/control/reset                  zurück an den Anfang
/api/control/speed?value=150        Tempo absolut setzen      (-600 bis 600)
/api/control/speed?delta=10         Tempo verändern
/api/control/fontsize?value=56      Schriftgröße absolut      (16 bis 200)
/api/control/fontsize?delta=4       Schriftgröße verändern
/api/control/onair?value=on|off     ON-AIR-Anzeige
/api/control/reload                 alle Displays neu laden
/api/control/status                 Zustand abfragen, ändert nichts
```

Jeder Aufruf antwortet mit dem Zustand nach der Ausführung — nützlich für eigene Skripte:

```json
{"ok":true,"command":"start","isPlaying":true,"isPaused":false,"speed":150,"fontSize":48,"onAir":true,"displays":2}
```
