package ai.linedesk.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assume.assumeTrue;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class OptionalPushTest {
    @Test
    public void pushCallsCompleteWithoutFirebase() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assumeTrue(context.getResources().getIdentifier("google_app_id", "string", context.getPackageName()) == 0);
        PushNotificationsPlugin push = new PushNotificationsPlugin() {
            @Override
            public Context getContext() {
                return context;
            }
        };

        RecordingCall signOut = new RecordingCall("unregister");
        push.unregister(signOut);
        assertEquals("resolved", signOut.result);

        RecordingCall enablePush = new RecordingCall("register");
        push.register(enablePush);
        assertEquals("UNAVAILABLE", enablePush.result);
    }

    private static final class RecordingCall extends PluginCall {
        String result;

        RecordingCall(String method) {
            super(null, "PushNotifications", "1", method, new JSObject());
        }

        @Override
        public void resolve() {
            result = "resolved";
        }

        @Override
        public void reject(String message, String code, Exception cause, JSObject data) {
            result = code;
        }
    }
}
