FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends sip-tester && rm -rf /var/lib/apt/lists/*
WORKDIR /scenarios
COPY *.xml *.csv ./
ENTRYPOINT ["sipp"]
