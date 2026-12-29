# What's new

## 0.1.254
_2026-12-29_
- Fixed: A damaged record in a file you unpack or restore is now left out or repaired, and a trip file with an impossibly large number is refused.

## 0.1.253
_2026-12-29_
- Fixed: Clear All Data now also removes waiting lookups, family cards and purchases not yet sent to YNAB, and says so before you confirm.

## 0.1.251
_2026-12-29_
- Fixed: Deleting a trip now also throws away its photos still waiting to be sent and the saved prices of items you had removed from it.

## 0.1.250
_2026-12-29_
- Fixed: Remove fingerprint now asks first, because without it only your 12 words can open the Factory key.

## 0.1.249
_2026-12-29_
- Fixed: closing the app while a Factory key is being made no longer leaves a key whose 12 words you never saw.

## 0.1.248
_2026-12-29_
- Fixed: A store, item or trip that is no longer there now says it was not found instead of loading for ever.

## 0.1.247
_2026-12-29_
- Fixed: if you leave the screen while a Factory key is being made, its 12 words are still shown to you.

## 0.1.246
_2026-12-29_
- Fixed: the phone's Back no longer reopens a form you have finished, the bottom bar shows where you are, and the City box is wide enough for a town's name.

## 0.1.245
_2026-12-29_
- Fixed: A reply to a budget idea that arrives after you leave Home is now there when you come back, and the app says so when your phone cannot save your answer.

## 0.1.244
_2026-12-29_
- Fixed: When the phone itself fails in Family, YNAB, Factory, notifications, receipts or the tutor, you now see a plain sentence instead of technical error text.

## 0.1.242
_2026-12-29_
- Fixed: On a trip, an item with no price yet now says so instead of showing $0.00.

## 0.1.241
_2026-12-29_
- Fixed: averages no longer show $0.00, or 100% accuracy, when there are no trips to work them out from.

## 0.1.240
_2026-12-29_
- Fixed: A trip file from an AI now finds an item saved without its barcode's leading zero instead of adding it again, and a date it cannot read is refused instead of becoming today.

## 0.1.239
_2026-12-29_
- Fixed: if unpacking a file, a Factory key action or turning off notifications fails after you leave the screen, the app now tells you, and a full phone no longer blanks the screen when you change the theme.

## 0.1.238
_2026-12-29_
- Fixed: If your phone cannot save a sorting tap, the app now says so instead of doing nothing.

## 0.1.237
_2026-12-28_
- Fixed: When something goes wrong on your phone itself, the app now says so instead of blaming YNAB or the factory.

## 0.1.236
_2026-12-28_
- Fixed: A shop that your trips or saved prices use can no longer be deleted, so they keep its name.

## 0.1.235
_2026-12-28_
- Fixed: Settings now has a Stores row, so you can correct a shop's name or delete it.

## 0.1.234
_2026-12-28_
- Fixed: Restoring a backup and importing items now say exactly what they replace and what they leave out.

## 0.1.233
_2026-12-28_
- Fixed: An item that has no price yet now says so instead of showing $0.00.

## 0.1.232
_2026-12-28_
- Fixed: the price report of an item you have no price for no longer shows zero as its lowest, highest, average and current price.

## 0.1.230
_2026-12-28_
- Fixed: a budget idea or reply that fails after you leave Home is now reported, and a charge your phone could not note is shown as entered in YNAB and is not entered twice.

## 0.1.229
_2026-12-28_
- Fixed: A backup or move file holding an old, badly saved value can be restored again, and a refused file now shows only its first three problems.

## 0.1.228
_2026-12-28_
- Fixed: When the connection drops half way through an answer from YNAB, the app now says the answer did not arrive whole instead of saying it cannot read it.

## 0.1.227
_2026-12-28_
- Fixed: A backup or import file with a broken entry is now refused, with nothing changed, instead of being saved and breaking a screen.

## 0.1.226
_2026-12-28_
- Fixed: when YNAB has taken a payee rule change and your phone then cannot save, the app now says so instead of saying it failed.

## 0.1.225
_2026-12-28_
- Fixed: If a change under Settings fails after you have moved to another screen, or a price list will not load, the app now tells you.

## 0.1.224
_2026-12-28_
- Fixed: A trip file from AI with a broken entry now says which one, and a barcode that lost its leading zero finds your item again.

## 0.1.223
_2026-12-27_
- Fixed: When something on your phone fails while you move, sort or clean up, the app now says so in plain words instead of showing technical text.

## 0.1.222
_2026-12-27_
- Fixed: Settings now has a "Backup and CSV" row, so you can back up your data to a file, restore it or export CSV files.

## 0.1.221
_2026-12-27_
- Fixed: The move file is named with your own day, a trip file with only a date lands on that day, and clearing a date box no longer breaks the Spending page.

## 0.1.220
_2026-12-27_
- Fixed: Importing a trips file again now gives lines showing "Unknown Item" their item back, and the import box says items are added too.

## 0.1.219
_2026-12-27_
- Fixed: The "View Full Price History Report" button on an item now opens its price report instead of a missing page.

## 0.1.217
_2026-12-27_
- Fixed: A price of $0.00 saved by an old import no longer shows in an item's price history, chart or report.

## 0.1.216
_2026-12-27_
- Fixed: A charge already entered in YNAB under an earlier date is no longer entered a second time.

## 0.1.215
_2026-12-27_
- Fixed: If your phone cannot save during a Merge in Clean up, it now says so and you can tap Merge again without the charge losing track of its YNAB entry.

## 0.1.213
_2026-12-27_
- Fixed: if an import, an undo, a receipt change or Clear All Data fails, the app now says so, even after you have moved to another screen.

## 0.1.212
_2026-12-27_
- Fixed: when an export or the removal of a payee rule fails, the app now says so in plain words.

## 0.1.211
_2026-12-27_
- Fixed: An answer from the server that stops halfway is now given up on after 30 seconds instead of being waited for for ever.

## 0.1.210
_2026-12-27_
- Fixed: a trip file with a number for a barcode now imports, and a trip import that fails says so in plain words.

## 0.1.209
_2026-12-27_
- Fixed: The date range's To box no longer shows tomorrow, and exports made in the evening carry today's date instead of the next day's.

## 0.1.208
_2026-12-27_
- Fixed: importing trips onto a phone that lacks some of the items now brings their names and price history along, instead of showing "Unknown Item".

## 0.1.207
_2026-12-26_
- Fixed: importing a trip no longer records $0.00 as a price you paid, Undo also removes a category the import filled in, and exporting an old imported trip gives its real date.

## 0.1.206
_2026-12-26_
- Fixed: after you reopen the app, a charge the other person sorted is listed under their name instead of "Another phone".

## 0.1.205
_2026-12-26_
- Fixed: when your phone cannot save something, Trade Tracker no longer treats it as a failed send or holds up your other lookups.

## 0.1.204
_2026-12-26_
- Fixed: when the factory, the licence check or your phone stays silent, the app now gives up and carries on instead of waiting for ever.

## 0.1.203
_2026-12-26_
- Fixed: Undo after Import from AI now puts your items' prices and barcodes back, a price of $0.00 no longer replaces a known price, and trips imported long ago are no longer priced as of the day you imported them.

## 0.1.202
_2026-12-26_
- Fixed: when your phone cannot save something, the app no longer sends the same item to the factory again, and it says plainly that the answer came but could not be saved.

## 0.1.201
_2026-12-25_
- Fixed: An old receipt, import or added item no longer replaces a newer price or shows up as bought today.

## 0.1.199
_2026-12-25_
- Fixed: checking an old receipt no longer replaces an item's newer price with the old one.

## 0.1.198
_2026-12-25_
- Fixed: when your phone cannot save during a receipt check, the app no longer says the receipt was not sent, and finishes late matches the next chance it gets.

## 0.1.197
_2026-12-25_
- Fixed: A price, quantity or weight below zero is no longer saved when you edit a line on a trip.

## 0.1.196
_2026-12-25_
- Fixed: The Budget ideas numbers and the Backend address are now saved when you finish typing, so a half-typed one is no longer used.

## 0.1.195
_2026-12-25_
- Fixed: If your phone cannot save a receipt's answer or send the receipt again, it now tells you and lets you try again.

## 0.1.194
_2026-12-25_
- Fixed: While a charge is being saved, it can no longer be handed to the other person, and a late receipt or suggestion no longer changes what you chose.

## 0.1.193
_2026-12-25_
- Fixed: A box now waits while what you typed in it is being sent or saved, so a change made in that moment is no longer lost.

## 0.1.192
_2026-12-25_
- Fixed: A trip budget or receipt total below zero is now refused, where before it could remove your budget or be saved.

## 0.1.191
_2026-12-25_
- Fixed: a save or delete that fails after you leave its screen now tells you what was not saved and lets you try again.

## 0.1.190
_2026-12-25_
- Fixed: when a Budget ideas number in Settings is empty or 0, the app now says which number it is still using.

## 0.1.189
_2026-12-25_
- Fixed: Trade Tracker now tells you when your phone could not save a check image, undo something on Clean up, or save a finished trip's receipt total.

## 0.1.188
_2026-12-24_
- Fixed: Importing items no longer fails altogether when one has a barcode you already use; the rest are added and the one left out is named.

## 0.1.187
_2026-12-24_
- Fixed: You can now save more than one item that has no barcode.

## 0.1.185
_2026-12-24_
- Fixed: When two phones sort the same charge into different YNAB accounts, it is now entered only once.

## 0.1.184
_2026-12-24_
- Fixed: Closing the app just as you tap Done on a card payment already entered as a transfer no longer credits someone else with sorting it.

## 0.1.183
_2026-12-24_
- Fixed: While a charge is being saved on the Sort sheet, its category, split, memo and account can no longer be changed.

## 0.1.182
_2026-12-24_
- Fixed: If your connection drops while you are sorting a charge, Trade Tracker no longer says the other person sorted it.

## 0.1.181
_2026-12-24_
- Fixed: a trip budget or receipt total that is not a number now asks you for one, instead of being silently dropped.

## 0.1.180
_2026-12-24_
- Fixed: Saving an item with a barcode another item already has now names that item, instead of asking you to try again.

## 0.1.179
_2026-12-24_
- Fixed: If you leave a page while it is still saving, the app now keeps you on the page you went to instead of pulling you back.

## 0.1.178
_2026-12-24_
- Fixed: Tapping a charge's notification now opens it even when the app already open would not move there.

## 0.1.177
_2026-12-24_
- Fixed: If the phone cannot save an Undo or a tap on a trip or item line, the app now says so, and Undo is still there to try again.

## 0.1.176
_2026-12-24_
- Fixed: The first barcode scan now works with no signal; the part that reads barcodes comes with the app.

## 0.1.175
_2026-12-24_
- Fixed: When the app cannot reach its server, or the server is slow, Done now checks YNAB for your other phone's entry before adding the charge.
- Fixed: Tapping a charge's notification now opens it even when the app already open would not move there.

## 0.1.174
_2026-12-24_
- Fixed: A charge you are saving is no longer said to be sorted on the other phone, and if the app closes before it is saved you now see it under Not saved.

## 0.1.173
_2026-12-24_
- Fixed: On Clean up, the cards no longer take changes while a write is being sent, so a late change is not silently lost.

## 0.1.172
_2026-12-23_
- Fixed: Saving a price, quantity or weight on a trip with the box empty no longer stores zero; it asks you to type a number.

## 0.1.171
_2026-12-23_
- Fixed: If your phone cannot save something you typed or photographed, the app now says so and lets you try again.

## 0.1.170
_2026-12-23_
- Fixed: The 'Update ready, tap to reload' banner no longer keeps staying up top after you tap it; if the old version will not let go, it says to close the app and open it again.

## 0.1.169
_2026-12-23_
- Fixed: A charge you are saving is no longer listed under Sorted today with the other person's name.

## 0.1.168
_2026-12-23_
- Fixed: Clean up no longer changes a category you have picked or ticked when a check picture or a suggestion answers late.

## 0.1.167
_2026-12-23_
- Fixed: If a charge could not be saved after you tapped Done, Home now says so and lets you try again.

## 0.1.166
_2026-12-23_
- Fixed: Clean up and Budget ideas now ask about every new shop instead of skipping about every second one, and a replaced check photo's late answer no longer covers the new one's.

## 0.1.165
_2026-12-23_
- Fixed: Tapping the word Price, Qty or Weight beside the small editor on a trip line now puts the cursor in its box.

## 0.1.164
_2026-12-23_
- Fixed: A slow Done or receipt reading no longer closes the charge you have open or replaces the category you picked while waiting.

## 0.1.163
_2026-12-23_
- Fixed: Tapping the words over a barcode box now puts the cursor in it, and a screen reader now names that box and the quantity buttons.

## 0.1.162
_2026-12-23_
- Fixed: in the window for identifying an item, tapping the word Category now puts you in its box.

## 0.1.160
_2026-12-23_
- Fixed: Pressing the microphone again right after letting go no longer loses or repeats the words you said.

## 0.1.158
_2026-12-23_
- New: Hold the microphone beside any text box to speak instead of type.

## 0.1.157
_2026-12-08_
- Fixed: A $0.00 card-verification alert now shows on Home, so it can be seen and dropped.

## 0.1.156
_2026-12-08_
- New: Clean up now marks two waiting YNAB charges that look like the same hold, and lets you drop any waiting charge (deleted in YNAB, after you confirm) or keep a marked one.

## 0.1.155
_2026-12-07_
- New: A charge that looks like a duplicate hold is marked on Home, and in the charge sheet you can Keep it or Drop it without writing anything to YNAB.

## 0.1.154
_2026-12-07_
- Fixed: Merging a doubled charge in Clean up now keeps the bank's own memo words instead of replacing them.

## 0.1.153
_2026-12-07_
- Fixed: changing an entry that YNAB's bank import already holds no longer wipes the bank's own memo words when you leave the memo blank.

## 0.1.152
_2026-12-07_
- New: Home now shows a charge that YNAB would not take, with the reason, and lets you try it again or discard it.

## 0.1.151
_2026-12-07_
- Fixed: editing a charge in Trade Tracker after the bank's copy took it no longer turns the bank's copy from cleared back to uncleared or renames its payee in YNAB.

## 0.1.150
_2026-12-07_
- Fixed: a charge is no longer entered in YNAB twice when the bank's copy is already there, and Clean up lists the charges already doubled so you can merge them with one tap.

## 0.1.149
_2026-12-01_
- New: when the Sort sheet asks which YNAB account a card belongs to, it now says why and that it only asks once.

## 0.1.148
_2026-11-25_
- New: A setting called "When a category is short" lets you choose Strict, which stops a charge its category cannot cover and says why, or Cleanup mode, which lets it through with a warning.

## 0.1.147
_2026-11-25_
- Fixed: Done now works when a category is short, with a line warning you, and a grey Done tells you why under the button.

## 0.1.146
_2026-11-25_
- Fixed: On the Sort sheet, the account drop-down for a card the app doesn't know now sits by the Done button, and if the account list is missing it says so.

## 0.1.145
_2026-11-23_
- Fixed: Undo after approving a page that included a split or a transfer no longer tries to change that charge's category.

## 0.1.144
_2026-11-23_
- Fixed: Undo after approving a page of Clean up cards now also puts back a check's memo that the Approve had written.

## 0.1.143
_2026-11-23_
- Fixed: after approving the ticked cards in Clean up you can now tap Undo, for ten seconds, to put them back as they were.

## 0.1.142
_2026-11-23_
- New: Removing a payee rule in Clean up now offers to put back the charges that rule approved.

## 0.1.141
_2026-11-21_
- Fixed: When the Sort sheet asks the factory about a charge from a shop whose charges come in very different sizes (like a phone bill and small top-ups), it now also tells it how big each kind was.

## 0.1.140
_2026-11-21_
- Fixed: A merchant whose charges come in very different sizes (like Mint Mobile's big renewals and small data top-ups) now gets the category its size went to on the Sort sheet, not one category for all.

## 0.1.139
_2026-11-21_
- Fixed: Clean up now suggests a payee's category by the size of the charge, so Mint Mobile's big renewal goes to Utilities and its small data top-ups to Stuff I Forgot to Budget For.

## 0.1.138
_2026-11-21_
- New: An Amazon charge's Memo on the Sort sheet is now filled in for you from the items in the Amazon order email.

## 0.1.135
_2026-11-21_
- Fixed: Refresh YNAB now fills in category balances that were saved before the app kept them.

## 0.1.134
_2026-11-21_
- Fixed: Clean up now says "Transfer payee missing" for a card payment whose card has no transfer payee in YNAB, instead of only saying it looks like a payment.

## 0.1.133
_2026-11-21_
- Fixed: a card payment now reads as a transfer in Home's Waiting list as well as on the Sort sheet, and the sheet says when YNAB has no transfer payee for the card.

## 0.1.132
_2026-11-21_
- New: A line whose price is clearly wrong has "Use an estimate", which asks the factory for a price and shows it as a Guess until the receipt or you set the real one.

## 0.1.131
_2026-11-20_
- Fixed: A Budget idea now names a few payees and says how many more, instead of listing every bank-text payee.

## 0.1.130
_2026-11-20_
- Fixed: a temporary card check that the bank mail forwarder marks as a hold now shows as the quiet hold line instead of vanishing.

## 0.1.129
_2026-11-20_
- Fixed: an item stored at $0.00 is now added to a trip with its last known price marked Guess, or with "Add price", instead of a silent $0.00 line.

## 0.1.128
_2026-11-20_
- Fixed: Sort now shows a card payment that YNAB already holds as a transfer as that transfer, instead of asking for a budget category.

## 0.1.127
_2026-11-20_
- Fixed: Clean up no longer guesses a spending category for a credit-card payment that YNAB has not yet matched as a transfer.

## 0.1.126
_2026-11-20_
- Fixed: Refresh YNAB now fills in which account a Transfer payee moves money to, for payees saved before that was kept.

## 0.1.125
_2026-11-20_
- Fixed: a card payment on the Sort sheet is still offered as a Transfer to the card after you rename that card's account in YNAB.

## 0.1.124
_2026-11-20_
- Fixed: A payment to one of your credit cards is now offered as a Transfer on the Sort sheet even when the card number is not yet matched to a YNAB account, and when it shows up on the card itself you choose which account paid it.

## 0.1.123
_2026-11-19_
- Fixed: A credit-card payment in Sort now shows as a transfer to that card instead of asking for a budget category.

## 0.1.122
_2026-11-17_
- Fixed: A receipt that fits one category now opens the Sort sheet showing just that category, with a button to show them all.

## 0.1.121
_2026-11-17_
- New: the Sort sheet now opens narrowed to the suggested category with its memo showing, and one tap of ✕ brings the full list back.

## 0.1.120
_2026-11-16_
- Fixed: The Sort sheet's buttons no longer sit under the phone's navigation bar in the installed app.

## 0.1.119
_2026-11-15_
- Fixed: the bottom bar of the installed app is no longer padded for a system bar the phone does not draw over the page.

## 0.1.117
_2026-11-13_
- Fixed: The "Update ready" bar no longer appears for an update that has nothing new in it; it installs quietly.

## 0.1.116
_2026-11-13_
- Fixed: the bottom bar is no longer thicker than its icons and labels, and pages end with a small gap above it.

## 0.1.115
_2026-11-13_
- Fixed: A button or text box that was partly hidden behind the bottom bar now scrolls up clear of it when you tap it.

## 0.1.114
_2026-11-13_
- Fixed: a one-dollar card check such as Google Pay's temporary authorization no longer shows up as a charge to sort; it is a quiet note that drops off by itself.

## 0.1.111
_2026-11-13_
- New: You can reply to a Budget idea in your own words; the app changes it, drops it or explains it, and remembers your reason for later ideas.

## 0.1.110
_2026-11-13_
- Fixed: a Clean up card no longer says "Unsure" after you have picked its category yourself.

## 0.1.109
_2026-11-12_
- Fixed: Discarding a photo that is waiting for the factory, or dismissing a failed price photo, can now be undone.

## 0.1.108
_2026-11-12_
- Fixed: Removing a payee rule on the Clean up page can now be undone.

## 0.1.107
_2026-11-12_
- Fixed: Removing a line from a trip in progress now offers Undo.

## 0.1.106
_2026-11-12_
- Fixed: after you pick a different category on a charge you photographed a receipt for, the sheet no longer keeps saying what the receipt chose.

## 0.1.105
_2026-11-12_
- Fixed: after you choose a different category on a Clean up card, the card no longer keeps the old guess line and says "Your pick." instead.

## 0.1.104
_2026-11-12_
- New: After "Import from AI" replaces a trip's items, an Undo button puts the trip back as it was.

## 0.1.103
_2026-11-12_
- Fixed: importing an AI file onto an existing trip now asks before it replaces that trip's items.

## 0.1.101
_2026-11-12_
- Fixed: Clean up's Approve and Skip buttons are no longer hidden behind the bottom bar.

## 0.1.99
_2026-11-12_
- Fixed: Adding a second picture to a check in Clean up now asks before it replaces the first, and Undo brings the first one back.

## 0.1.98
_2026-11-12_
- New: A payee rule now tells you when it approved a charge the category had no money for, and a setting lets you make it leave such charges for you instead.

## 0.1.97
_2026-11-12_
- New: A Clean up transfer says what moved, from which account to which, what kind it is and whether YNAB has matched the other side, and a charge YNAB already put in a category says so and comes ticked.

## 0.1.96
_2026-11-12_
- New: Home suggests new budget categories, with an amount, for spending that keeps landing in Stuff I Forgot to Budget For.

## 0.1.95
_2026-11-12_
- New: Home now lists what your payee rules approved for you in the last week, each with an Undo.

## 0.1.94
_2026-11-12_
- Fixed: Clean up now suggests Ready to Assign, not a spending category, for money coming in, and Always makes a Ready to Assign rule.

## 0.1.93
_2026-11-12_
- New: Checks now wait at the end of Clean up, where you can add a picture of each check and the app reads who it was paid to and suggests the category.

## 0.1.92
_2026-11-12_
- New: On a Clean up payee card, one tap on "Always <category>" approves all of that payee's waiting transactions and approves its new ones by itself from then on, with Undo and a Payee rules list to remove it.

## 0.1.91
_2026-11-11_
- Fixed: the phone notification for Gmail's forwarding confirmation now says to confirm Gmail forwarding and opens the Family settings, instead of reading like a new charge.

## 0.1.90
_2026-11-11_
- Fixed: Clean up now puts anything it cannot place in Stuff I Forgot to Budget For, unticked, and only suggests Food or Household for places you have used them before.

## 0.1.89
_2026-11-11_
- New: A Clean up screen lists the transactions YNAB has not approved, grouped by payee with a suggested category, the sure ones already ticked, and approves a page of them in one tap.

## 0.1.87
_2026-11-05_
- New: The old address now tells you the app has moved and takes you to Move so you can pack up this phone.

## 0.1.86
_2026-11-05_
- New: The suggestion on a charge now says how much is left in its category, and shows when the charge would overspend it, without a tap.

## 0.1.84
_2026-11-05_
- New: Moving to a new address: a new phone can unpack the file the old address packed, and everything comes across.

## 0.1.83
_2026-11-05_
- New: Settings has a new Move card whose "Pack up this phone" button saves everything on this phone, photos and key included, into one file to carry to a new address.

## 0.1.79
_2026-11-04_
- New: The Sort sheet suggests the category a store's charges usually go to in YNAB, not the last one, and remembers when you change it unless you tick Just this once.

## 0.1.78
_2026-11-04_
- Fixed: The Sort sheet no longer says the suggestion took too long when the factory answered in a few seconds, and a late suggestion still fills in the category.

## 0.1.76
_2026-11-04_
- Fixed: the YNAB account you choose for a card on the Sort sheet is now remembered, so the next charge on that card no longer asks again.

## 0.1.75
_2026-11-04_
- New: Trade Tracker's Home now says "Track what you spend" under the title and calls the trips total "Spent on Trips".

## 0.1.74
_2026-11-04_
- Fixed: The blocked-notifications notice now tells you where to allow them (App info for the installed app, Chrome's site settings in a browser tab) and goes away by itself when you come back after allowing them.

## 0.1.72
_2026-11-03_
- Fixed: The app no longer asks for your fingerprint or 12 words again each time you reopen it within the same day.

## 0.1.71
_2026-11-03_
- Fixed: Clear All Data now also forgets when the last card or order alert came, so Settings no longer says forwarding works afterwards.

## 0.1.70
_2026-11-03_
- Fixed: Settings, Family keeps saying forwarding works, with the time of the last card alert, even after every alert has been sorted.

## 0.1.69
_2026-11-03_
- Fixed: Settings, Family now shows Gmail's forwarding confirmation as a link you tap, and says plainly when forwarding works or when no mail has come yet, instead of waiting forever.

## 0.1.68
_2026-11-02_
- Fixed: A product the factory finished looking up after your receipt was read now takes its receipt line and price on its own.

## 0.1.67
_2026-11-02_
- Fixed: A receipt line now matches an item you scanned a moment before sending, even if the factory was still naming it, and takes the receipt's price in place of the guess.

## 0.1.66
_2026-11-02_
- Fixed: a scanned item whose answer the factory has already sent now fills in when you next open the app, and the line only says the factory did not send it back after the app has looked and found nothing.

## 0.1.65
_2026-11-02_
- Fixed: A lookup the factory never answers now says it did not come back as soon as you open the trip, even if the app was closed the whole time, with Try again beside Fill by hand.

## 0.1.64
_2026-10-31_
- Fixed: when the factory never answers the tutor on a form, it now says so after a minute and offers Retry instead of waiting for ever.

## 0.1.63
_2026-10-31_
- New: On the Sort sheet you can photograph the receipt and the app splits the charge across your categories for you, tax included.

## 0.1.62
_2026-10-31_
- New: The Sort sheet now opens with a suggested category (or split) and a one-line reason, so one tap finishes a charge.

## 0.1.61
_2026-10-31_
- Fixed: A price or item lookup the factory never answers is now sent again once, and then says plainly that it did not come back, with Try again beside Fill by hand, instead of waiting forever.

## 0.1.60
_2026-10-30_
- Fixed: the amber badge on a price the factory read now says "Price read", and tapping it tells you what to do.

## 0.1.58
_2026-10-30_
- New: Charges from the family's card alerts wait on Home; tap one to put it in a YNAB category or split it, and Done writes it to YNAB and clears it from the other phone.

## 0.1.57
_2026-10-30_
- New: Settings has a Family section with the family's shared alert address, the Gmail filter steps, Gmail's confirmation code when it arrives, and a list of your cards.

## 0.1.55
_2026-10-30_
- New: Settings has a YNAB switch, off by default, that connects your YNAB budget with a token kept sealed on this phone.

## 0.1.53
_2026-10-30_
- New: Settings has a search box, and Import Trip from AI says "Needs a licence" and links to Factory until the licence is held.

## 0.1.50
_2026-10-27_
- Fixed: If a screen ever breaks, the app now shows a friendly 'Something went wrong' page with a way home instead of a technical error page.

## 0.1.49
_2026-10-23_
- Fixed: The bottom menu (Home, Trips, Items, Reports, Settings) no longer hides behind the phone's own Back/Home/Recents buttons on Android.

## 0.1.47
_2026-10-23_
- Fixed: When you give the tutor a store's name, city and state in one go, it now says the form is ready instead of asking about Notes.

## 0.1.46
_2026-10-23_
- New: The scanner now reads the small stacked code on a produce sticker, so scanning a mango or an apple finds the item by its PLU.

## 0.1.45
_2026-10-23_
- New: Every form for an item or a store now has a "Let the tutor do it" button that asks you for each field in turn and fills the form in for you.

## 0.1.42
_2026-10-18_
- New: Taking the price-tag photo of an unknown item now sends it straight away; there is no Done button to tap any more.

## 0.1.41
_2026-10-18_
- Fixed: The receipt camera now focuses sharply on a receipt up close (tap the picture to focus, pinch to zoom), and has a Use phone camera button.

## 0.1.40
_2026-10-18_
- New: An ended trip's Edit screen now has a Scan button, so you can scan items you forgot, and a trip still in progress shows 'In progress' in Trips and opens straight to the live trip.

## 0.1.39
_2026-10-18_
- Fixed: a scan the phone has not sent now says why (offline, licence not checked, no licence) and what to do, instead of claiming it is waiting on the factory; an unchecked licence is re-checked by itself when the phone comes back online.

## 0.1.37
_2026-10-14_
- Fixed: Send receipt now accepts a much longer shopping trip instead of saying the grist is too large to send.

## 0.1.36
_2026-10-13_
- Fixed: a receipt that lists the same item on two lines now raises that item's count to 2 instead of adding a second "no barcode" line.

## 0.1.35
_2026-10-13_
- Fixed: A receipt checked while the app was in the background now shows its answer when you come back, instead of saying the factory never answered.

## 0.1.32
_2026-10-10_
- New: Settings shows this phone's key as a QR code for Postern to scan.

### The phone's key as a QR code

Settings shows this phone's key as a QR code for Postern to scan, above the key text and Copy. The key text now draws its zero with a slash, so a 0 cannot be read as an o.

## 0.1.31
_2026-10-10_
- No visible change

## 0.1.30
_2026-10-10_
- No visible change

## 0.1.29
_2026-10-10_
- No visible change

## 0.1.28
_2026-10-10_
- No visible change

## 0.1.27
_2026-10-10_
- Fixed: A photo the factory could not read a price from no longer leaves the item at $0.00; it gets the best guess marked Guess.

## 0.1.26
_2026-10-10_
- New: preview each photo with Retake, and a clear Package / Price tag camera.

## 0.1.25
_2026-10-10_
- New: The photo camera is sharper and works like a normal camera: pinch to zoom and tap to focus on the price tag.

## 0.1.24
_2026-10-10_
- No visible change

## 0.1.23
_2026-10-10_
- No visible change

## 0.1.22
_2026-10-10_
- No visible change

## 0.1.21
_2026-10-10_
- No visible change

## 0.1.20
_2026-10-10_
- No visible change

## 0.1.19
_2026-10-10_
- Fixed: Sending a receipt photo to the factory now keeps working if you leave the trip page, and the answer is applied when it arrives.

## 0.1.18
_2026-10-10_
- Fixed: The receipt card now tells you whether the factory is locked or the key has no licence, and lets you unlock it with your fingerprint right there.

## 0.1.17
_2026-10-10_
- Fixed: The Licence line in Settings now tries the chain again on its own, has a Check again button, and counts a licence issued from Postern while the key is locked.

## 0.1.16
_2026-10-10_
- Fixed: Send receipt no longer fails on a normal-sized trip, and a trip too big for one request now tells you how many lines it can check.

## 0.1.15
_2026-10-10_
- No visible change

## 0.1.14
_2026-10-10_
- Fixed: The title bar at the top of each screen now stays flush at the top instead of floating below a gap that the page scrolled through.

## 0.1.13
_2026-10-09_
- No visible change

## 0.1.12
_2026-10-09_
- Fixed: the 'Update ready' banner is now amber with dark text, so it stands out from the app's blue bars.

## 0.1.11
_2026-10-09_
- New: The bar at the bottom of a trip now says how many prices are guesses, so you can see why the subtotal is lower than what the receipt says.

## 0.1.10
_2026-10-09_
- New: A finished trip can now take a photo of its receipt, which fixes the prices and fills in the Actual Total.

## 0.1.9
_2026-10-09_
- New: When TradeTracker cannot find a price for a scanned item it now fills in a best guess, marks it 'Guess' and counts it in your trip total until the receipt or you give the real price.

## 0.1.8
_2026-10-09_
- New: End Trip now lets you place the receipt lines it could not match, either on a trip line or as a new item, and marks trip lines that are not on the receipt.

## 0.1.7
_2026-10-09_
- Fixed: tapping Update no longer hangs on 'Updating…'.

## 0.1.6
_2026-10-09_
- New: End Trip can read a photo of your receipt and fix each line's price and the receipt total for you, keeping the barcodes and listing what changed.

## 0.1.5
_2026-10-09_
- New: Per-pound items can now have a fractional weight like 2.03 lb, and a photo of a weighed label fills in both the price per pound and the weight so the total comes out right.

## 0.1.4
_2026-10-09_
- No visible change

## 0.1.3
_2026-10-09_
- New: You can now set how many of a brand-new item you are buying while it is still waiting on the factory, and it keeps that number when it fills in.

## 0.1.2
_2026-10-09_
- No visible change

## 0.1.1
_2026-10-09_
- No visible change

## 0.1.0
_2026-10-05_

### Credits and thanks

Settings > About now has a **Credits and thanks** link to a new About screen. It opens with
Newton's line ("If I have seen further it is by standing on the shoulders of Giants.") and
credits every library, tool, data source, service and borrowed idea the app stands on, each
with its name as the link, what it is used for, its licence and what we changed. The README
has the same list, and a test fails if a runtime dependency is missing from it.

### The licence is read from the Postern door

With the key unlocked, Settings > Factory now asks the Postern door whether the key is
licensed for TradeTracker, so an issued licence shows **Held** and photo lookups are sent
(it used to say **Could not check**, because the chain check only reads the holder's own
address history). If the door cannot be reached the chain check's answer stands; locked,
nothing is asked of the door. Offline use is unchanged.

### Photo lookups through the factory

An unknown barcode no longer ends at a blank form. The scanner opens a photo screen:
take a **Package** photo, optionally a **Shelf tag** photo, then **Done** (or **Skip**
the tag; **Type it instead** keeps the old manual form). The item joins the trip at
once as a pending line ("Waiting on the factory") that counts for nothing until it is
filled in, and fills itself in (name, category, unit, price from the tag) when the
factory's answer lands, usually within minutes. A filled price carries a **Check price**
badge (or **Add price** when the tag gave none); tapping it, or editing the line,
clears it. A failed lookup shows why, with **Retry**.

A known item's price can also be refreshed from its shelf tag: **Photo price** on the
trip row or the item page takes one photo and, when the answer lands, updates the
price (flagged **Check price**) and adds a price-history entry. An unreadable tag says
**No price read** and leaves the old price alone.

Pending lines show as pending on the trip detail, edit and end-trip pages, and stay out
of the CSV and JSON exports and the AI trip export.

Settings > **Factory** holds the app's key, with no passphrase: **Make key** shows a
12-word recovery phrase once and the public key to **Copy**, and where the device can do
WebAuthn it asks for your fingerprint at once and keeps a fingerprint-wrapped copy; the
key's **Licence** (read from the chain, collection `trade-tracker`) must be *held* before
anything is sent. **Unlock with fingerprint** opens the key for the day; the **12 words**
field is the fallback, and the only unlock on a device with no WebAuthn. **Use fingerprint**
adds the fingerprint later and **Remove fingerprint** deletes only that copy, so the 12
words still open the key. A key made earlier with a passphrase still opens with it.

Offline-first is unchanged: without a key or licence, scans, trips and items work as
before, and waiting lookups simply wait.
