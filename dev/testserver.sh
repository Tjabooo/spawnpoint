#!/bin/sh
# Dev-only throwaway Minecraft servers on the dashboard machine for spawnpoint testing.
# Needs a template server in $HOME/.local/share/spawnpoint-dev/template and a JDK in .../jdk (see docs/DEV.md).
# usage: testserver.sh create NAME PORTBASE   (game=PORTBASE, rcon=+1, mgmt=+2)
#        testserver.sh start|stop|restart|status|rm NAME
set -e
D="$HOME/.local/share/spawnpoint-dev"
cmd=$1; name=$2
case "$cmd" in
create)
  base=${3:?portbase}
  I="$D/instances/$name"; [ -e "$I" ] && { echo "exists: $I"; exit 1; }
  mkdir -p "$I"; cp -a "$D/template" "$I/server"
  cat > "$I/start.sh" <<EOS
#!/bin/sh
cd "\$(dirname "\$0")/server" || exit 1
exec nice -n 10 $D/jdk/bin/java -Xms1G -Xmx2G -XX:+UseG1GC -jar fabric-server-launch.jar nogui
EOS
  chmod +x "$I/start.sh"
  P="$I/server/server.properties"
  pw=$(head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 24)
  sed -i -e "s/^server-port=.*/server-port=$base/" -e "s/^query.port=.*/query.port=$base/" \
    -e "s/^enable-rcon=.*/enable-rcon=true/" -e "s/^rcon.port=.*/rcon.port=$((base+1))/" -e "s/^rcon.password=.*/rcon.password=$pw/" \
    -e "s/^broadcast-rcon-to-ops=.*/broadcast-rcon-to-ops=false/" \
    -e "s/^management-server-enabled=.*/management-server-enabled=true/" -e "s/^management-server-port=.*/management-server-port=$((base+2))/" \
    -e "s/^management-server-tls-enabled=.*/management-server-tls-enabled=false/" -e "s/^level-type=.*/level-type=minecraft\\\\:flat/" \
    -e "s/^motd=.*/motd=spawnpoint test $name/" -e "s/^online-mode=.*/online-mode=false/" -e "s/^server-ip=.*/server-ip=127.0.0.1/" "$P"
  echo "created $I (game $base, rcon $((base+1)) pw $pw, mgmt $((base+2)))";;
start|stop|restart|status) systemctl --user "$cmd" "spawnpoint-test@$name.service" --no-pager ${4:+};;
rm) systemctl --user stop "spawnpoint-test@$name.service" 2>/dev/null || true; rm -rf "$D/instances/$name";;
*) sed -n '2,5p' "$0";;
esac
