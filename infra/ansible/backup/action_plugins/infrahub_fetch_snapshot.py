"""Fetch into fresh controller staging; publishDownload verifies both SHA-256 digests."""
from pathlib import Path

from ansible.errors import AnsibleActionFail, AnsibleError
from ansible.plugins.action import ActionBase


class ActionModule(ActionBase):
    _supports_check_mode = False

    def run(self, tmp=None, task_vars=None):
        result = super().run(tmp, task_vars)
        connection = self._connection
        if connection.become:
            raise AnsibleActionFail('Backup transfer must run as the SSH login')
        if connection.transport == 'ssh' and connection.get_option('ssh_transfer_method') != 'sftp':
            raise AnsibleActionFail('Backup transfer requires SFTP')

        source = Path(self._task.args['src'])
        destination = Path(self._task.args['dest'])
        try:
            destination.mkdir(mode=0o700)
            # builtin.fetch falls back to slurp even without become when stat lacks a checksum.
            for name in ('backup.tar.gz', 'backup.tar.gz.sha256'):
                connection.fetch_file(str(source / name), str(destination / name))
        except (AnsibleError, OSError):
            # A normal task failure lets the play attempt cleanup even on a transport error.
            raise AnsibleActionFail('Could not transfer backup pair') from None
        result['changed'] = True
        return result
