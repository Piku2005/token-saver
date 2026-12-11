package com.piku.bikeintercom;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;

/** Reads coded tracker SMS ("BKIC1 ...") from the saved friend's number only. */
public class SmsIn extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(i.getAction())) return;
        SmsMessage[] msgs = Telephony.Sms.Intents.getMessagesFromIntent(i);
        if (msgs == null || msgs.length == 0) return;
        StringBuilder body = new StringBuilder();
        String from = msgs[0].getOriginatingAddress();
        for (SmsMessage m : msgs) body.append(m.getMessageBody());
        String b = body.toString();
        if (!b.startsWith(Tracker.TAG + " ")) return;
        Tracker.get(c).onSms(from, b);
    }
}
