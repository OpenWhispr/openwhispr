package com.openwhispr.dictation

import android.media.AudioDeviceInfo
import android.media.MediaRecorder
import org.junit.Assert.*
import org.junit.Test

class DictationMicrophoneTest {
  @Test fun dictationKeepsAndroidRoutingUntilTheUserChoosesAnotherInput() {
    for (owner in listOf("bubble", "practice", "in_app")) {
      assertEquals(DictationMicrophone.DEFAULT, DictationMicrophone.choice(null, owner))
      assertEquals(DictationMicrophone.DEFAULT, DictationMicrophone.choice("unknown", owner))
      for (choice in DictationMicrophone.entries) assertEquals(choice, DictationMicrophone.choice(choice.wire, owner))
    }
  }

  @Test fun meetingRouteIsIndependentOfDictation() {
    for (choice in DictationMicrophone.entries)
      assertEquals(DictationMicrophone.DEFAULT, DictationMicrophone.choice(choice.wire, "meeting"))
    assertEquals(MediaRecorder.AudioSource.VOICE_RECOGNITION, DictationMicrophone.DEFAULT.source)
  }

  @Test fun usbAndPhoneSelectDifferentInputs() {
    assertTrue(DictationMicrophone.PHONE.matches(AudioDeviceInfo.TYPE_BUILTIN_MIC))
    assertFalse(DictationMicrophone.PHONE.matches(AudioDeviceInfo.TYPE_USB_DEVICE))
    assertTrue(DictationMicrophone.USB.matches(AudioDeviceInfo.TYPE_USB_DEVICE))
    assertFalse(DictationMicrophone.USB.matches(AudioDeviceInfo.TYPE_BUILTIN_MIC))
    assertEquals(MediaRecorder.AudioSource.MIC, DictationMicrophone.USB.source)
  }

  @Test fun explicitRoutesRejectTheWrongInput() {
    val phone = AudioDeviceInfo.TYPE_BUILTIN_MIC
    val usb = AudioDeviceInfo.TYPE_USB_DEVICE
    assertTrue(DictationMicrophone.PHONE.accepts(22, 24, phone))
    assertFalse(DictationMicrophone.PHONE.accepts(22, 32, usb))
    assertTrue(DictationMicrophone.USB.accepts(32, 32, usb))
    assertFalse(DictationMicrophone.USB.accepts(32, 33, usb))
    assertFalse(DictationMicrophone.USB.accepts(32, 22, phone))
  }

  @Test fun theLevelCheckDistinguishesNoFramesDigitalSilenceAndTheDictationThreshold() {
    assertEquals("interrupted", MicrophoneCheck.signal(0, 0))
    assertEquals("silent", MicrophoneCheck.signal(48000, 0))
    assertEquals("quiet", MicrophoneCheck.signal(48000, 179))
    assertEquals("sound", MicrophoneCheck.signal(48000, 180))
  }
}
