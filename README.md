# Tesla Energy Gauges

Three display-only virtual thermostats for Homebridge 2. In Celsius, 67°C means 67% charge. The plugin advertises a 0–100 range in whole degrees. Apple Home controls the layout and may limit the visible range. Try demo mode before connecting Home Assistant.

| Accessory | Live data | Demo |
| --- | --- | --- |
| Powerwall Battery | Current state of charge | 0°C |
| Powerwall Backup Reserve | Configured reserve | 50°C |
| Tesla Vehicle Battery | Current charge, independent of charge limit | 100°C |

Home sees thermostats and may include them in climate summaries, Siri responses and scenes. Put them in a separate Energy room, exclude them from summaries where possible and keep them out of heating automations. Heat mode is virtual and the heating state stays off. A dial change resets to the reading after about 250 ms. The plugin has no service calls or device controls.

## Install on macOS

Use the Homebridge host with Node 24 and the npm installation used by Homebridge. Back up your Homebridge configuration first. While signed into GitHub, download this private repository via Code → Download ZIP. Extract it, open Terminal in the extracted folder and run the following.

```sh
npm pack --ignore-scripts
npm install --global --ignore-scripts --omit=dev ./homebridge-tesla-energy-gauges-0.1.0.tgz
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

Restart the child bridge and compare all three values against Home Assistant. The plugin rounds to whole percentages and polls every 60 seconds by default (15–900 seconds supported). Each poll uses three authenticated GET requests to /api/states/{entity_id} with redirects blocked. An invalid or missing reading reports a communication error until a valid reading returns. A valid reading can still be old if the upstream sensor is stale.

## Removal and tests

To remove, unpair only the dedicated child bridge, remove this platform in Homebridge, uninstall the plugin and revoke its dedicated token. For development, run `npm install --ignore-scripts` and `npm test`. Tests use Homebridge 2.5.1 and simulated Home Assistant responses. They do not exercise an iPhone.
