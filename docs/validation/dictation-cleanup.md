# Dictation cleanup in History

Use a test profile with local History enabled. Select a self-hosted cleanup model and keep audio retention off. Dictate a sentence into a blank editor.

1. Delay transcription, then delay cleanup. History shows the current stage and one elapsed clock, including when opened after capture stops. Cancel a recording during processing and check that the indicator clears.
2. Have the cleanup endpoint respond with HTTP 500 and `{"error":{"message":"model name=example failed to load"}}`. Check that the endpoint receives one request. The existing fallback notice reports the failure and the editor receives the unformatted text once.
3. In History, check that the text remains copyable and **Retry cleanup** appears. Retry with the endpoint still failing. The saved text and retry action should remain.
4. Restore the endpoint and retry. The current cleanup model receives the saved raw text. Only that History entry changes. Verify that there was no second transcription request or paste and that the saved raw text is unchanged.
5. Repeat with a delayed response and delete the entry before it returns. The entry must stay deleted.
6. Turn cleanup off with a failed entry in History. The failure label remains visible while the retry button disappears.
7. With cleanup back on, set a snippet to `{{date_iso}} / {{clipboard}}`. Copy a synthetic value, dictate its trigger and force cleanup to fail. Copy a different synthetic value, change the template and retry in the same account. The original date and clipboard text must remain in History. Check that only the spoken trigger reached the provider and that the retry did not read the clipboard. If cleanup drops the trigger, the saved entry and its failure label must remain unchanged.
8. Switch test accounts during a pending retry, then switch back. The old request must stay cancelled. Check that no transcript reaches the second account's provider and that History is unchanged.

Older entries with identical saved and raw text can use **More actions → Retry cleanup**. This does not identify them as failures. Translation entries keep their existing retry behavior.
