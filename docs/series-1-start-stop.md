# Remote start and stop on the Espresso Series 1

We have found no report of anyone starting or stopping a Series 1 shot over Fellow's API. This page holds the evidence, the command forms worth trying, and the order to try them in. Add a row to **Results** after every live test.

## What is known

| Fact | Source |
|---|---|
| `PATCH solo/…/start?confirm=true` with no body gets a 200 and the machine ignores it, on 2.3.20 and 2.5.15 | [curvia notes](https://github.com/ehthayer/curvia/blob/HEAD/FELLOW_API.md), our tests |
| Adding `settingsVersion` to a start is refused: 400, `property settingsVersion should not exist` | our test |
| The Fellow app (Android 1.4.6) has no Series 1 start, stop, rinse or clean. Those calls are built as `/devices/{id}/…`, never `/solo/devices/{id}/…`, and the string `remoteBrewing` does not appear in the app | app bundle |
| On the Aiden, the app sends `/start` with `{profileId, amountOfWater}`, or with no body for Instant Brew. It adds `?confirm=true` only from the screen that lists brewing problems | app bundle |
| The app's stop is `/stop` with no body and no `confirm` | app bundle |
| `start` allows exactly the Aiden's two fields, `profileId` and `amountOfWater`. A named profile needs a water amount from 150 to 1500, which is the Aiden's own range in mL, so this route looks like a copy of the Aiden's. It refuses `dose`, `ratio`, `volume`, `duration` and the other names we tried | our field check |
| On the Aiden, the cloud can refuse a start with a reason: the app handles 405, 409 and a reply carrying the machine's state | app bundle |
| Aiden firmware before 1.5.16 accepted a start and ignored it, as the Series 1 does now | [FellowAiden-HomeAssistant](https://github.com/kristofferR/FellowAiden-HomeAssistant) |
| On the Aiden, a working start returns the profile and water amount. On the Series 1 the reply is empty | same project, our tests |

The most likely explanation is that Series 1 firmware does not implement remote brewing yet. If so, every form below will be accepted and ignored, or refused.

## Start forms

| `variant` | Request | Why it might differ |
|---|---|---|
| `app` | `solo/…/start` | No `confirm`, as the app sends first. `confirm` may be hiding a reason the cloud would otherwise give |
| `profile` | `solo/…/start` `{"profileId": "<active>"}` | Names the recipe, as the app does for the Aiden. An empty start may leave the machine with nothing to brew |
| `profile-confirmed` | `solo/…/start?confirm=true` `{"profileId": "<active>"}` | For when `profile` is answered with a warning |
| `profile-water` | `solo/…/start` `{"profileId": "<active>", "amountOfWater": 150}` | The app's complete Aiden request. 150 is the least Fellow accepts, probably mL, so use a cup that holds at least 300 mL |
| `profile-water-confirmed` | `solo/…/start?confirm=true`, same body | `profile-water` with the flag the app adds after a warning |
| `original` | `solo/…/start?confirm=true` | Known to be ignored. Re-test after firmware updates |

## Stop forms

| `variant` | Request | Why it might differ |
|---|---|---|
| `app` | `solo/…/stop` | Same form as the app. Never sent before |
| `original` | `solo/…/stop?confirm=true` | Sent once on 2.5.15, but with no shot running, so it proved nothing |

Even on the Aiden, stop did not reliably cancel a brew. Never treat it as a safety control.

## Test plan

Every command needs someone at the machine, ready to stop it by hand, and a fresh yes for that one command. Send each once. Never retry.

**Set up:** machine on and at its ready screen, empty portafilter locked in, cup underneath, Lever active.

**Part 1: stop.** This goes first because it does not depend on start working.

1. On the machine, set Settings > Customization > Brew stop to **Time**. The profile then runs for a fixed time, so an early finish cannot be the machine reaching its target volume.
2. Start a shot by hand, then send stop `app`. Note the shot time on the panel.
3. Compare that with the profile's planned time. Clearly shorter, and ending as the command went out, means stop works. Repeat once to rule out chance.
4. If the shot ran to the end, repeat with `original`.

**Part 2: start.** End this part at the first form that runs water.

1. `check_espresso_start_fields`. If `profileId` is refused, skip `profile` and `profile-confirmed`.
2. Start `app`. A refusal with a reason is useful: fix that cause before going on.
3. Start `profile`.
4. Start `profile-confirmed`, only if `profile` was answered with a warning.
5. Start `profile-water`, then `profile-water-confirmed`, with the large cup.

**Afterwards:** set Brew stop back to what it was.

Every start form has now been tried on 2.5.15 and none has been seen to start a shot. When the firmware version changes, re-test `app` and `profile-water`.

Do not use the Aiden's address (`devices/…` without `solo/`). It answers 404 for a Series 1, and the forms that used it have been removed.

## Results

Times are UTC.

| Date | Firmware | Command | Fellow's reply | Machine |
|---|---|---|---|---|
| 2027-01-01 19:39 | 2.5.15 | start `original` | accepted, empty | faint hum, no water. Stop was sent 3.7 s later |
| 2027-01-01 19:39 | 2.5.15 | stop `original` | accepted, empty | unknown: no shot seen running |
| 2027-01-01 19:41 | 2.5.15 | start `original` | accepted, empty | nothing. No device field changed in 29 s |
| 2027-01-01 | 2.5.15 | start with `settingsVersion` | refused, 400 | not reached |
| 2027-01-01 21:56 | 2.5.15 | start `app` | accepted, empty | nothing. No device field changed in 29 s |
| 2027-01-01 21:58 | 2.5.15 | field check | refused, 400, as intended | not reached |
| 2027-01-01 22:15 | 2.5.15 | start `profile` | refused, 400, needs `amountOfWater` | not reached |
| 2027-01-01 22:15, 22:16 | 2.5.15 | start `profile-water`, twice | accepted, empty | nothing |
| 2027-01-01 22:17 | 2.5.15 | start `profile-water-confirmed` | accepted, empty | nothing |
| 2027-01-01 22:19 | 2.5.15 | start at the Aiden's address, with and without a body | refused, 404, `Device could not be found` | not reached |
| 2027-01-01 22:19 | 2.5.15 | set Lever active again, then start `profile-water` | accepted, empty | no shot reported |
| 2027-01-01 22:26 | 2.5.15 | start `profile-water` | accepted, empty | no shot reported |
| 2027-01-01 22:44 | 2.5.15 | start `app` | accepted, empty | no shot reported |
| 2027-01-01 22:45, 22:46 | 2.5.15 | start `profile-water`, twice | accepted, empty | no shot reported |
