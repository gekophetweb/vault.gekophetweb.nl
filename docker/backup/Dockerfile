# The newest release, no version lock: compose builds it with pull: true.
FROM postgres:latest
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
# The image ships a non-root postgres user; the dumps volume must be writable by it.
RUN mkdir -p /backups && chown postgres:postgres /backups
USER postgres
# Unhealthy when the newest daily dump is older than 26 h (the first 26 h after start count as healthy).
HEALTHCHECK --interval=10m --timeout=10s --start-period=1m --retries=1 CMD ["/usr/local/bin/backup.sh", "health"]
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["loop"]
