#!/bin/bash
# release.yml: a fresh WSL distribution as a person has it — a user of their
# own and systemd — holding this checkout and the archives just built.
set -e
useradd -m -s /bin/bash person
printf '[boot]\nsystemd=true\n[user]\ndefault=person\n' > /etc/wsl.conf
apt-get update -qq
apt-get install -y -qq curl git >/dev/null
cp -r . /home/person/src
chown -R person:person /home/person/src
