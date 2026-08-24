# Open Teleprompter — Installationsanleitung

Diese Anleitung führt vom leeren Rechner bis zum laufenden Teleprompter mit iPad.
Vorkenntnisse sind nicht nötig. Wer nur das Stream Deck einrichten will, findet das
in [STREAMDECK.md](STREAMDECK.md).

**Zeitaufwand:** etwa 15 Minuten beim ersten Mal.

---

## Wie das Programm aufgebaut ist

Es gibt **zwei Seiten**, die über das Netzwerk miteinander reden:

| Seite | Wo sie läuft | Wofür |
|---|---|---|
| **Controller** | Auf dem Rechner, an dem jemand sitzt | Text laden, Tempo, Start/Pause |
| **Display** | Auf dem iPad, Monitor oder in der Prompter-Halterung | Zeigt nur den laufenden Text |

Beide werden vom selben Programm ausgeliefert — es reicht also **ein** Rechner, auf dem
der Server läuft. Alle weiteren Geräte rufen ihn nur im Browser auf, dort wird nichts
installiert.

Es dürfen beliebig viele Displays gleichzeitig verbunden sein. Sie zeigen denselben Text
zeilengleich an, auch bei völlig unterschiedlichen Bildschirmgrößen.

---

## Schritt 1: Node.js installieren

Node.js ist die Laufzeitumgebung, die den Server betreibt. Einmal installiert, ist sie
für alle künftigen Starts vorhanden.

**Prüfen, ob schon vorhanden.** Terminal öffnen (macOS: `cmd`+`Leertaste`, „Terminal"
eingeben) und eintippen:

```sh
node --version
```

Erscheint eine Versionsnummer wie `v20.11.0` oder höher, ist alles da → weiter zu
Schritt 2. Erscheint `command not found`, dann:

**macOS / Windows:** Auf <https://nodejs.org> die **LTS**-Version herunterladen und den
Installer durchklicken. Danach das Terminal einmal schließen und neu öffnen, sonst kennt
es den neuen Befehl noch nicht.

**Linux (Debian/Ubuntu):**

```sh
sudo apt update && sudo apt install nodejs npm
```

> **Mindestversion:** Node 14. Getestet mit Node 20 und 24.

---

## Schritt 2: Den Ordner ablegen

Den kompletten Programmordner an einen festen Platz kopieren — zum Beispiel in den
Benutzerordner oder auf den Schreibtisch. Der Pfad darf sich später nicht mehr ändern,
sonst findet das Startskript sich selbst nicht mehr.

Der Ordner muss unter anderem diese Dateien enthalten:

```
server.js          das Programm
controller.html    die Bedienoberfläche
display.html       die Anzeigeseite
start.command      das Startskript  ← damit wird gestartet
.env.example       die Konfigurationsvorlage
package.json       Liste der benötigten Bausteine
```

---

## Schritt 3: Konfiguration anlegen

Hier werden alle Einstellungen gesetzt — **an genau einer Stelle**, nicht verteilt im
Programmcode.

Terminal öffnen, in den Ordner wechseln und die Vorlage kopieren:

```sh
cd ~/Desktop/teleprompter        # Pfad ggf. anpassen
cp .env.example .env
```

Jetzt die neue Datei `.env` in einem Texteditor öffnen und ausfüllen. Jeder Eintrag ist
in der Datei selbst ausführlich erklärt. Das Wichtigste in Kürze:

### PUBLIC_HOST — der einzige Wert, der wirklich gesetzt werden muss

Sobald ein **zweites Gerät** (iPad, zweiter Monitor am anderen Rechner) mitspielen soll,
muss hier die Netzwerkadresse des Server-Rechners stehen.

Grund: Ohne diesen Wert zeigt der Controller die Display-Adresse als `localhost` an. Auf
dem iPad bedeutet „localhost" aber *das iPad selbst* — der QR-Code führt dann ins Leere.

Die eigene IP herausfinden:

```sh
ipconfig getifaddr en0     # macOS, WLAN
ipconfig getifaddr en1     # macOS, LAN-Kabel
hostname -I                # Linux
ipconfig                   # Windows → "IPv4-Adresse"
```

Das Ergebnis eintragen:

```
PUBLIC_HOST=192.168.1.42
```

> **Tipp für den festen Einsatz:** Eine per DHCP vergebene IP kann sich nach einem
> Router-Neustart ändern. Im Router eine feste Adresse für den Rechner reservieren, dann
> stimmt der Eintrag dauerhaft.

### REFERENCE_WIDTH — die Zeilenlänge auf allen Displays

Bestimmt, wie viele Wörter auf eine Zeile passen — und zwar auf **allen** Displays
gleich. Standard `820px` entspricht einem iPad im Hochformat. Für ein iPad im Querformat
`1180px` eintragen.

Kleinerer Wert = kürzere Zeilen und größere Schrift, größerer Wert = umgekehrt.

### PORT und CONTROL_TOKEN

`PORT` nur ändern, wenn 8080 belegt ist. `CONTROL_TOKEN` ist ein optionales Passwort für
die Stream-Deck-Steuerung — siehe [STREAMDECK.md](STREAMDECK.md).

---

## Schritt 4: Starten

**macOS:** Doppelklick auf `start.command`.

**Linux / alternativ im Terminal:**

```sh
sh start.command
```

Beim allerersten Start installiert das Skript automatisch die benötigten Bausteine
(dauert etwa eine halbe Minute). Danach erscheint:

```
-------------------------------------------------------------
  Open Teleprompter startet

  Controller (auf diesem Rechner):
     http://localhost:8080/controller.html

  Display (auf iPad / zweitem Bildschirm):
     http://192.168.1.42:8080/display.html

  Beenden mit Strg+C
-------------------------------------------------------------
```

Dieses Fenster muss **offen bleiben**, solange der Teleprompter läuft. Schließen beendet
den Server.

> **macOS meldet „Entwickler nicht verifiziert"?** Einmal mit Rechtsklick auf
> `start.command` → *Öffnen* → *Öffnen* bestätigen. Danach geht der Doppelklick.
>
> **„Permission denied"?** Einmalig ausführbar machen:
> `chmod +x start.command`

---

## Schritt 5: Controller und Display öffnen

**Controller** auf dem Server-Rechner im Browser aufrufen:

```
http://localhost:8080/controller.html
```

**Display** auf dem iPad: den QR-Code aus dem Controller abfotografieren, oder die
Adresse direkt eintippen:

```
http://192.168.1.42:8080/display.html
```

Im Controller erscheint das iPad daraufhin oben in der Geräteliste mit grünem Punkt.

> **Auf dem iPad zum Vollbild:** Safari → Teilen-Symbol → *Zum Home-Bildschirm*. Von
> dort gestartet, läuft die Anzeige ohne Adressleiste und ohne Safari-Bedienelemente.
>
> **Bildschirm darf nicht einschlafen:** iPad → Einstellungen → Anzeige & Helligkeit →
> Automatische Sperre → *Nie*.

---

## Schritt 6: Erster Durchlauf

1. Im Controller Text ins große Feld einfügen oder eine `.txt`/`.docx` hochladen
2. *Format for Teleprompter* für saubere Absätze
3. **Speed** einstellen — 150 Wörter/Minute ist ein normales Sprechtempo
4. **Start** drücken

Der Text läuft auf allen verbundenen Displays gleichzeitig los.

---

## Die Geräteliste im Controller

Oben zeigt der Controller jedes verbundene Display an. Daran lässt sich der Zustand
ablesen, ohne auf die Bildschirme zu schauen:

| Anzeige | Bedeutung |
|---|---|
| Grüner Punkt | Verbunden |
| Roter Punkt + „lost …" | Verbindung weg (WLAN?), Eintrag bleibt 5 Minuten stehen |
| **OLD CODE** (rot) | Läuft auf veraltetem Programmstand und lädt sich gerade selbst neu |
| **+2.3 words** (gelb) | Weicht leicht von der Sollposition ab — normal, unter 1 Wort wird nichts angezeigt |
| **+7.0 words** (rot) | Deutliche Abweichung — siehe Problembehebung |

---

## Problembehebung

**Das iPad zeigt „Diese Seite kann nicht geöffnet werden"**
Die Adresse stimmt nicht oder das iPad hängt in einem anderen Netz. Prüfen: Ist
`PUBLIC_HOST` in `.env` richtig gesetzt? Sind beide Geräte im **selben** WLAN? Manche
Gäste-WLANs blockieren die Verbindung zwischen Geräten grundsätzlich — dann ein anderes
Netz nutzen.

**Verbunden, aber der Text bewegt sich nicht**
Im Controller **Start** gedrückt? Steht **Speed** auf 0? Bei 0 hält der Text bewusst an.

**Displays zeigen unterschiedliche Stellen**
Zuerst in der Geräteliste nachsehen. Steht dort **OLD CODE**, lädt sich das Gerät gerade
neu — kurz warten. Steht eine rote Wortzahl, half meist ein Klick auf *Reload Displays*.
Danach die Zahl erneut prüfen.

**Nach einer Programmänderung wirkt sich nichts aus**
Der Server liest `server.js` nur beim Start. Also: Fenster mit `Strg`+`C` beenden und
`start.command` erneut starten.

**Port ist belegt („EADDRINUSE")**
Ein anderer Server läuft schon auf 8080. Entweder beenden, oder in `.env` einen anderen
`PORT` eintragen.

---

## Betrieb mit Docker (optional)

Wer Docker bevorzugt, braucht Schritt 1 und 4 nicht:

```sh
docker build -t open-teleprompter .

docker run -d --restart unless-stopped \
  -p 8080:8080 \
  -e PUBLIC_HOST=192.168.1.42 \
  -e REFERENCE_WIDTH=820px \
  --name teleprompter \
  open-teleprompter
```

Die Einstellungen werden hier über `-e` gesetzt statt über `.env`. `--restart
unless-stopped` sorgt dafür, dass der Container nach einem Neustart des Rechners von
selbst wieder hochkommt.

---

## Was wohin gehört

| Datei | Zweck | Anfassen? |
|---|---|---|
| `.env` | **Deine Einstellungen** | Ja — hier wird konfiguriert |
| `.env.example` | Vorlage mit Erklärungen | Nur als Referenz |
| `start.command` | Startskript | Nein |
| `server.js` | Server und Steuerlogik | Nein |
| `controller.*` | Bedienoberfläche | Nein |
| `display.*` | Anzeigeseite | Nein |
| `node_modules/` | Automatisch installierte Bausteine | Nein |

Alles, was im normalen Betrieb eingestellt wird, steht in `.env`. Der Rest bleibt, wie
er ist.
