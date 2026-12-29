#!/bin/sh
# The controller supplies the entire dynamic inventory on stdin, including _meta.hostvars.
case "$1" in
  --list) exec cat ;;
  --host) echo '{}' ;;
  *) exit 1 ;;
esac
