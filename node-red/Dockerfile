FROM nodered/node-red:3.1

# Bake the sensor-simulator flow and settings into the image. On first start,
# Docker seeds the empty node-red-data volume from the image's /data.
COPY settings.js /data/settings.js
COPY flows.json /data/flows.json
