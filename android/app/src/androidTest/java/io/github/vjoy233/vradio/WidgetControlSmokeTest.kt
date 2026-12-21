package io.github.vjoy233.vradio

import android.content.Intent
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.vjoy233.vradio.player.PlayerHolder
import io.github.vjoy233.vradio.widget.WidgetCommands
import io.github.vjoy233.vradio.widget.RadioWidgetProvider
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 桌面 Widget 控制面回归（#147）：WidgetCommands.toggle / stepFav 必须经 PlaybackService
 * 的 MediaSession 自定义命令真正到达 PlayerHolder，且用完的 MediaController 必须释放。
 *
 * 根因：MediaController 所有方法只能在应用主线程调用——原实现从 Dispatchers.IO 调
 * sendCustomCommand，Media3 抛 IllegalStateException 又被 runCatching 静默吞掉 → Widget
 * 三个按钮全部无响应。本用例无需 fixture/网络：空台 toggle 走 onPlayLast 探针、stepFav
 * 走 onStepFav 探针（直调 + provider 广播两条路），并观察 session 的连接控制器数量在命令完成后回落。
 */
@RunWith(AndroidJUnit4::class)
class WidgetControlSmokeTest {
  @get:Rule val guard = TestUtil.dataGuard()

  @Test
  fun widgetCommandsReachPlayerAndReleaseController() {
    val instr = InstrumentationRegistry.getInstrumentation()
    val ctx = instr.targetContext
    val oldPlayLast = PlayerHolder.onPlayLast
    val oldStepFav = PlayerHolder.onStepFav
    val toggled = AtomicBoolean(false)
    val stepped = AtomicInteger(0)
    try {
      instr.runOnMainSync {
        PlayerHolder.stop()   // 空台：toggle 应走 onPlayLast（产品实现为续播上次）
        PlayerHolder.onPlayLast = { toggled.set(true) }
        PlayerHolder.onStepFav = { d -> stepped.set(d) }
      }
      // 基线含产品自连控制器（PlayerHolder.ensure 异步完成）：先等它就绪，否则单跑本类时可能
      // 基线取在自连完成之前，末尾把产品自连误报成「Widget 控制器未释放」
      assertTrue("PlayerHolder 自连 10s 内未完成，无法取稳定基线", await({
        var connected = false
        instr.runOnMainSync { connected = PlayerHolder.isSelfControllerConnected() }
        connected
      }, 10_000))
      val baseline = AtomicInteger(-1)
      instr.runOnMainSync { baseline.set(PlayerHolder.session.connectedControllers.size) }

      instr.runOnMainSync { WidgetCommands.toggle(ctx) }
      assertTrue("Widget 播放/暂停 8s 内未到达 PlayerHolder（主线程调用被拒/命令未送达）",
        await({ toggled.get() }, 8_000))

      // 完整点击链路：provider.onReceive → WidgetCommands（相同 UID 的广播可送达 exported=false 的 receiver）
      toggled.set(false)
      ctx.sendBroadcast(Intent(ctx, RadioWidgetProvider::class.java)
        .setAction(RadioWidgetProvider.ACTION_PLAY_PAUSE))
      assertTrue("Widget 播放/暂停广播 8s 内未到达 PlayerHolder", await({ toggled.get() }, 8_000))

      instr.runOnMainSync { WidgetCommands.stepFav(ctx, -1) }
      assertTrue("Widget 上一收藏 8s 内未到达 PlayerHolder", await({ stepped.get() == -1 }, 8_000))

      stepped.set(0)
      ctx.sendBroadcast(Intent(ctx, RadioWidgetProvider::class.java)
        .setAction(RadioWidgetProvider.ACTION_PREV))
      assertTrue("Widget 上一收藏广播 8s 内未到达 PlayerHolder（方向应 -1）",
        await({ stepped.get() == -1 }, 8_000))

      stepped.set(0)
      ctx.sendBroadcast(Intent(ctx, RadioWidgetProvider::class.java)
        .setAction(RadioWidgetProvider.ACTION_NEXT))
      assertTrue("Widget 下一收藏广播 8s 内未到达 PlayerHolder", await({ stepped.get() == 1 }, 8_000))

      // #147 旁证：点击后绑定连接数 +N 且不释放。修后 controller 必须在命令完成后 release 回落到基线。
      var after = -1
      val deadline = SystemClock.elapsedRealtime() + 5_000
      while (SystemClock.elapsedRealtime() < deadline) {
        instr.runOnMainSync { after = PlayerHolder.session.connectedControllers.size }
        if (after <= baseline.get()) break
        SystemClock.sleep(100)
      }
      assertTrue("Widget 用完的 MediaController 未释放（连接数 ${baseline.get()} -> $after）",
        after <= baseline.get())
    } finally {
      instr.runOnMainSync {
        PlayerHolder.onPlayLast = oldPlayLast
        PlayerHolder.onStepFav = oldStepFav
        PlayerHolder.stop()
      }
    }
  }

  private fun await(cond: () -> Boolean, timeoutMs: Long): Boolean {
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    while (SystemClock.elapsedRealtime() < deadline) {
      if (cond()) return true
      SystemClock.sleep(50)
    }
    return cond()
  }
}
