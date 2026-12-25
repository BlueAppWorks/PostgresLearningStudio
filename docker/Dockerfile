# Local development database only (the app itself runs on Snowflake App Runtime, not in a container).
FROM postgres:17
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17-pg-hint-plan \
 && rm -rf /var/lib/apt/lists/*
