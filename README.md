# Tesla Energy Gauges

Up to four display-only virtual thermostats for Homebridge 2. In Celsius, 67°C means 67% charge. Battery and reserve dials span 0–100°C. Solar spans 0–101°C. Each supports whole degrees or tenths. Apple Home controls the layout and may limit the visible range. Try demo mode before connecting Home Assistant.

| Accessory | Live data | Demo |
| --- | --- | --- |
| Powerwall Battery | Current state of charge | 0°C |
| Powerwall Backup Reserve | Configured reserve | 50°C |
| Tesla Vehicle Battery | Current charge, independent of charge limit | 100°C |
| Solar Generation | Instantaneous output scaled to array capacity | 101°C |

Home sees thermostats and may include them in climate summaries, Siri responses and scenes. Put them in a separate Energy room, exclude them from summaries where possible and keep them out of heating automations. Heating and cooling are display signals only. A dial change resets to the reading after about 250 ms. The plugin has no service calls or device controls.

## Upgrade to 0.2.2

Keep the existing platform and child bridge settings. Run the following with the same account and npm installation as before, then restart Homebridge so it loads the new code.

```sh
npm install --global --omit=dev --ignore-scripts https://codeload.github.com/Makk1000/homebridge-tesla-energy-gauges/tar.gz/refs/heads/main
```

Existing settings retain the original three dials and whole numbers by default. Confirm demo is off in live use. Open Plugins → Tesla Energy Gauges → Plugin Config. General opens first. Type a whole number from 15 to 900 in Polling interval (seconds). Click each heading to expand or collapse its settings. Collapsing a section leaves the gauge enabled. After changing visibility, save and restart Homebridge.

| Option | Behaviour |
|---|---|
| showBattery, showReserve, showVehicle | Each defaults on. Turn one off to unregister only that dial. |
| showSolar | Defaults off. Supply solar and solarCapacityW before enabling. |
| oneDecimal | Show tenths across the dials. Home controls the final formatting. |
| showPowerwallActivity | Use powerwallPower, a signed sensor in W or kW. Heating means charging, cooling means discharging. |
| positiveCharging | Enable if the sensor is positive during known charging. Default assumes negative charging. |
| idleWatts | Magnitudes up to this many watts appear idle. Default 50 W. |
| showVehicleActivity | Use vehicleCharging, a vehicle status sensor reporting Charging or a binary_sensor on only during charging. |

The current thermostat activity carries the charging indication. A target label such as “Heat to” alone does not indicate activity. Apple Home controls colours and labels. Check the first readings against the source. Charger load or plug presence can include preconditioning and cannot reliably establish vehicle charging. An unavailable activity reading reports an error for the mode characteristic. Turn the indicator off to use the percentage alone.

From 0.2.2 the solar dial displays 101 × instantaneous generation / installed DC capacity, limited to 0–101°C. The sensor can report W or kW. Keep solarCapacityW in watts. On a 10,100 W array, 5.05 kW reads 50.5°C with tenths enabled and 10.1 kW reads 101°C. Check any automations using the previous solar scale. Avoid daily energy in kWh, forecasts and net export.

Hidden dials and their indicators make no requests. Hiding removes the accessory from Apple Home. Re-enabling reuses its UUID but room assignments, names, scenes and automations may need restoring. Keep the child bridge paired. If settings fail validation, check the logs and correct the settings before expecting any change.

### Find local sources

In Home Assistant Developer Tools → Template, run this read-only template locally. It lists candidate power and charging entities without requesting credentials.

```jinja
{% for e in states if e.domain in ['sensor','binary_sensor'] %}
{% if (e.attributes.get('unit_of_measurement') in ['W','kW'] and e.entity_id | regex_search('solar|battery|powerwall|photovoltaic|_pv_')) or e.entity_id | regex_search('charging_state|_charging$|charge_state') %}
{{ e.entity_id }} = {{ e.state }} {{ e.attributes.get('unit_of_measurement','') }}
{% endif %}
{% endfor %}
```

## Install on macOS

Use the Homebridge host with Node 24 and the npm installation used by Homebridge. Back up your Homebridge configuration first. While signed into GitHub, download this repository via Code → Download ZIP. Extract it, open Terminal in the extracted folder and run the following.

```sh
npm pack --ignore-scripts
npm install --global --ignore-scripts --omit=dev ./homebridge-tesla-energy-gauges-0.2.2.tgz
```

Refresh the Homebridge UI. If needed, restart Homebridge for discovery. In Plugins, configure **Tesla Energy Gauges** with **Demo mode** enabled. Use the plugin's child bridge settings to give it a dedicated child bridge with its own unused port and unique username. Save and restart as prompted. Pair only the new child bridge in Apple Home using its QR code. Leave existing bridges and pairings intact.

With Home set to Celsius, check all three demo readings and move the middle dial. It should return to 50. If Home clamps either endpoint, the full range is unverified on that client. Do not rely on the displayed values until checked.

## Connect live readings

Create a long-lived access token in a dedicated non-admin Home Assistant user's profile. The token inherits that user's permissions. Keep it off GitHub and out of Homebridge configuration. Run this in macOS zsh as the Homebridge service account to create a new token file. The prompt hides input.

```zsh
(
  set -e
  umask 077
  mkdir -p "$HOME/.tesla-energy-gauges"
  set -C
  read -rs 'ha_token?Paste Home Assistant token and press Return: '
  echo
  [[ -n "$ha_token" ]]
  print -r -- "$ha_token" > "$HOME/.tesla-energy-gauges/token"
)
```

Use the plugin settings to disable Demo mode and enter the HTTPS origin and three entity IDs from Developer Tools → States. Each must report a numeric state with unit %. Keep the child bridge settings. Here is an example platform entry with placeholders.

```json
{
  "platform": "TeslaEnergyGauges",
  "name": "Tesla Energy Gauges",
  "demo": false,
  "url": "https://example.invalid",
  "battery": "sensor.powerwall_charge",
  "reserve": "number.powerwall_backup_reserve",
  "vehicle": "sensor.vehicle_battery_level",
  "interval": 60
}
```

The default token path is ~/.tesla-energy-gauges/token under the service account. Set tokenFile to an absolute path if needed. Use a regular file with mode 600. Leave allowLocalHttp off to protect the token in transit.

Restart the child bridge and compare all three values against Home Assistant. The plugin rounds to whole percentages and polls every 60 seconds by default (15–900 seconds supported). Each poll uses authenticated GET requests for enabled sources only to /api/states/{entity_id} with redirects blocked. An invalid or missing reading reports a communication error until a valid reading returns. A valid reading can still be old if the upstream sensor is stale.

## Removal and tests

To remove, unpair only the dedicated child bridge, remove this platform in Homebridge, uninstall the plugin and revoke its dedicated token. For development, run `npm install --ignore-scripts` and `npm test`. Tests use Homebridge 2.5.1 and simulated Home Assistant responses. They do not exercise an iPhone.
