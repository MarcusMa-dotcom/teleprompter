#!/bin/sh
# =============================================================================
#  Open Teleprompter - Startskript
# =============================================================================
#
#  Doppelklick unter macOS startet damit den Server. Unter Linux:
#      sh start.command
#
#  Das Skript macht drei Dinge:
#      1. es wechselt in seinen eigenen Ordner
#      2. es liest die Datei .env ein (falls vorhanden)
#      3. es startet den Server und zeigt die fertigen Adressen an
#
#  Zum Beenden: Strg+C druecken oder das Terminal-Fenster schliessen.
# =============================================================================

# ---------------------------------------------------------------------------
# 1. In den Ordner wechseln, in dem dieses Skript liegt.
#    Beim Doppelklick startet macOS sonst im Benutzerordner und faende
#    weder server.js noch .env.
# ---------------------------------------------------------------------------
cd "$(dirname "$0")" || exit 1

# ---------------------------------------------------------------------------
# 2. Konfiguration einlesen.
#    "set -a" sorgt dafuer, dass jede in .env gesetzte Variable automatisch an
#    den Server weitergereicht wird, ohne sie einzeln aufzaehlen zu muessen.
#    Fehlt die Datei, laeuft alles mit den eingebauten Standardwerten weiter.
# ---------------------------------------------------------------------------
if [ -f .env ]; then
    set -a
    . ./.env
    set +a
    echo "Konfiguration aus .env geladen."
else
    echo "Hinweis: keine .env gefunden - es gelten die Standardwerte."
    echo "         Vorlage kopieren mit:  cp .env.example .env"
fi

# ---------------------------------------------------------------------------
# 3. Pruefen, ob Node.js installiert ist, bevor eine kryptische Fehlermeldung
#    kommt.
# ---------------------------------------------------------------------------
if ! command -v node > /dev/null 2>&1; then
    echo ""
    echo "FEHLER: Node.js ist nicht installiert."
    echo "        Siehe INSTALLATION.md, Abschnitt 'Schritt 1'."
    echo ""
    exit 1
fi

# ---------------------------------------------------------------------------
# 4. Abhaengigkeiten nachinstallieren, falls der Ordner node_modules fehlt.
#    Das passiert genau einmal, naemlich beim allerersten Start auf einem
#    neuen Rechner.
# ---------------------------------------------------------------------------
if [ ! -d node_modules ]; then
    echo "Erster Start: installiere Abhaengigkeiten ..."
    npm install || exit 1
fi

# ---------------------------------------------------------------------------
# 5. Adressen anzeigen und Server starten.
#    PUBLIC_HOST ist die Adresse, unter der ANDERE Geraete den Rechner
#    erreichen; ohne diesen Wert kann hier nur localhost stehen.
# ---------------------------------------------------------------------------
PORT_ANZEIGE="${PORT:-8080}"
HOST_ANZEIGE="${PUBLIC_HOST:-localhost}"

echo ""
echo "-------------------------------------------------------------"
echo "  Open Teleprompter startet"
echo ""
echo "  Controller (auf diesem Rechner):"
echo "     http://localhost:${PORT_ANZEIGE}/controller.html"
echo ""
echo "  Display (auf iPad / zweitem Bildschirm):"
echo "     http://${HOST_ANZEIGE}:${PORT_ANZEIGE}/display.html"
echo ""
echo "  Beenden mit Strg+C"
echo "-------------------------------------------------------------"
echo ""

exec node server.js
