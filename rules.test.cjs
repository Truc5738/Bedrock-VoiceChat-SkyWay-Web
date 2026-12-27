const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const fs = require("fs");

(async () => {
  const testEnv = await initializeTestEnvironment({
    projectId: "voice-bedrock-test",
    database: {
      rules: fs.readFileSync("firebase.rules.json", "utf8"),
      host: "127.0.0.1",
      port: 9000
    }
  });

  let totalAssertions = 0;
  let passedAssertions = 0;
  const check = async (label, promise, shouldSucceed) => {
    totalAssertions++;
    if (shouldSucceed) await assertSucceeds(promise);
    else await assertFails(promise);
    passedAssertions++;
    console.log("[PASS #" + passedAssertions + "] " + label);
  };

  const assertTransactionRejected = async (txPromise) => {
    let rejected = false;
    try {
      const res = await txPromise;
      if (!res.committed) {
        rejected = true;
      }
    } catch (e) {
      rejected = true;
    }
    if (!rejected) {
      throw new Error("Expected transaction to be rejected or uncommitted, but it committed!");
    }
  };

  try {
    const hostDb = testEnv.authenticatedContext("host_uid_01").database();
    const guest1Db = testEnv.authenticatedContext("guest_uid_02").database();
    const guest2Db = testEnv.authenticatedContext("guest_uid_03").database();
    const attackerDb = testEnv.authenticatedContext("attacker_uid_04").database();
    const unauthDb = testEnv.unauthenticatedContext().database();
    const roomId = "room_survival_01";
    const room = "rooms/" + roomId;
    const createdAt = Date.now();

    await check("1. Chặn truy cập khi chưa đăng nhập", unauthDb.ref("rooms").get(), false);
    await check("2. Chặn tạo phòng giả hostUid", attackerDb.ref(room).set({
      hostUid: "host_uid_01", title: "Giả", hostName: "Hacker", locked: false, closed: false, activeGuestUid: "", createdAt
    }), false);
    await check("3. Chặn tạo phòng thiếu field bắt buộc (thiếu closed)", hostDb.ref(room).set({
      hostUid: "host_uid_01", title: "Thiếu field", hostName: "Player01", locked: false, activeGuestUid: "", createdAt
    }), false);
    await check("4. Chủ phòng tạo phòng 1-1 hợp lệ", hostDb.ref(room).set({
      hostUid: "host_uid_01", title: "Minecraft Survival", hostName: "Player01", locked: false, closed: false, activeGuestUid: "", createdAt
    }), true);
    await check("5. Chặn host sửa riêng lẻ field hostUid", hostDb.ref(room + "/hostUid").set("attacker_uid_04"), false);
    await check("6. Chặn host sửa riêng lẻ field createdAt", hostDb.ref(room + "/createdAt").set(createdAt + 1000), false);
    await check("7. Chặn host sửa riêng lẻ field hostName", hostDb.ref(room + "/hostName").set("FakeHost"), false);
    await check("8. Chặn tiêm field lạ (memberCount) vào phòng", hostDb.ref(room + "/memberCount").set(999), false);
    await check("9. Chặn gán activeGuestUid cho UID chưa gửi join_request", hostDb.ref(room + "/activeGuestUid").set("attacker_uid_04"), false);

    const approveWithTransaction = async (candidateGuestUid) => {
      // Wait for the initial value event so the transaction updater has a
      // synchronized local value before competing transactions are started.
      const ref = hostDb.ref(room);
      await new Promise((resolve, reject) => {
        const onRoomValue = (snapshot) => {
          ref.off("value", onRoomValue);
          if (!snapshot.exists()) {
            reject(new Error("Room disappeared before approval transaction"));
          } else {
            resolve(snapshot.val());
          }
        };
        ref.on("value", onRoomValue, reject);
      });

      const txPromise = ref.transaction((roomData) => {
        console.log("[TX-DEBUG] target=" + candidateGuestUid +
          ", currentRoom=" + JSON.stringify(roomData));

        // null means the local transaction value is unavailable. Abort safely;
        // never return null, because that would delete the room node.
        if (roomData === null) {
          return undefined;
        }

        if (!roomData.closed && roomData.activeGuestUid === "") {
          return Object.assign({}, roomData, {
            activeGuestUid: candidateGuestUid
          });
        }
        return undefined;
      }, (error, committed, snapshot) => {
        console.log("[TX-RESULT] target=" + candidateGuestUid +
          ", error=" + (error ? error.message : "null") +
          ", committed=" + committed +
          ", val=" + JSON.stringify(snapshot ? snapshot.val() : null));
      }, false);

      return txPromise;
    };
    await check("10. Chặn transaction duyệt UID không có join_request",
      assertTransactionRejected(approveWithTransaction("attacker_uid_04")).then(async () => {
        const snap = await hostDb.ref(room + "/activeGuestUid").get();
        if (snap.val() !== "") {
          throw new Error("Expected activeGuestUid to remain empty, got " + snap.val());
        }
      }), true);

    await check("11. Khách 1 gửi join_request", guest1Db.ref("join_requests/" + roomId + "/guest_uid_02").set({ guestName: "Player02", createdAt: Date.now() }), true);
    await check("12. Khách 2 gửi join_request đồng thời", guest2Db.ref("join_requests/" + roomId + "/guest_uid_03").set({ guestName: "Player03", createdAt: Date.now() }), true);
    await check("13. Chạy 2 transaction duyệt Khách 1 và Khách 2 đồng thời (chỉ 1 người trúng slot)",
      Promise.all([approveWithTransaction("guest_uid_02"), approveWithTransaction("guest_uid_03")]).then(([a, b]) => {
        const count = [a.committed, b.committed].filter(Boolean).length;
        if (count !== 1) throw new Error("Expected 1 committed tx, got " + count);
      }), true);

    const winnerUid = (await hostDb.ref(room + "/activeGuestUid").get()).val();
    const loserUid = winnerUid === "guest_uid_02" ? "guest_uid_03" : "guest_uid_02";
    const winnerName = winnerUid === "guest_uid_02" ? "Player02" : "Player03";
    const loserName = loserUid === "guest_uid_02" ? "Player02" : "Player03";
    const winnerDb = winnerUid === "guest_uid_02" ? guest1Db : guest2Db;
    const loserDb = loserUid === "guest_uid_02" ? guest1Db : guest2Db;
    const member = "room_members/" + roomId + "/";
    const signal = "webrtc_signaling/" + roomId + "/" + winnerUid;

    await check("14. Chủ phòng thêm người thắng transaction vào room_members", hostDb.ref(member + winnerUid).set({ name: winnerName, mutedByHost: false, joinedAt: Date.now() }), true);
    await check("15. Chủ phòng xóa join_request của người thắng", hostDb.ref("join_requests/" + roomId + "/" + winnerUid).remove(), true);
    await check("16. Chặn chủ phòng thêm người thua transaction vào room_members", hostDb.ref(member + loserUid).set({ name: loserName, mutedByHost: false, joinedAt: Date.now() }), false);
    await check("17. Chặn giải phóng slot activeGuestUid trước khi xóa thành viên", hostDb.ref(room + "/activeGuestUid").set(""), false);

    await check("18. Chủ phòng mute thành viên trong phòng", hostDb.ref(member + winnerUid + "/mutedByHost").set(true), true);
    await check("19. Chặn thành viên tự bỏ mute", winnerDb.ref(member + winnerUid + "/mutedByHost").set(false), false);
    await check("20. Chặn thành viên ghi thêm field lạ vào node member", winnerDb.ref(member + winnerUid + "/isAdmin").set(true), false);
    await check("21. Chặn thành viên ghi offer giả thay chủ phòng", winnerDb.ref(signal + "/offer").set({ type: "offer", sdp: "v=0\\r\\no=- 11111 2 IN IP4 127.0.0.1" }), false);
    await check("22. Thành viên ghi ICE candidate #0 hợp lệ", winnerDb.ref(signal + "/guest_candidates/0").set({ candidate: "candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 }), true);
    await check("23. Chặn ghi đè ICE candidate #0 đã tồn tại", winnerDb.ref(signal + "/guest_candidates/0").set({ candidate: "candidate:overwrite", sdpMid: "0", sdpMLineIndex: 0 }), false);
    await check("24. Chặn người ngoài đọc signaling của thành viên", loserDb.ref(signal).get(), false);

    await check("25. Chủ phòng đuổi thành viên hiện tại", hostDb.ref(member + winnerUid).remove(), true);
    await check("26. Chặn thành viên bị đuổi tiếp tục ghi ICE candidate #1", winnerDb.ref(signal + "/guest_candidates/1").set({ candidate: "candidate:after_kick", sdpMid: "0", sdpMLineIndex: 0 }), false);
    await check("27. Chủ phòng dọn signaling của thành viên bị đuổi", hostDb.ref(signal).remove(), true);
    await check("28. Chủ phòng giải phóng slot activeGuestUid = ''", hostDb.ref(room + "/activeGuestUid").set(""), true);
    await check("29. Chủ phòng duyệt luân phiên người thứ 2 bằng transaction", approveWithTransaction(loserUid), true);
    await check("30. Chủ phòng thêm người thứ 2 vào room_members", hostDb.ref(member + loserUid).set({ name: loserName, mutedByHost: false, joinedAt: Date.now() }), true);
    await check("31. Chủ phòng xóa join_request của người thứ 2", hostDb.ref("join_requests/" + roomId + "/" + loserUid).remove(), true);

    await check("32. Chủ phòng đóng phòng (closed = true)", hostDb.ref(room + "/closed").set(true), true);
    await check("33. Chặn mở lại phòng (closed = false)", hostDb.ref(room + "/closed").set(false), false);
    await check("34. Chặn host sửa title khi phòng đã đóng", hostDb.ref(room + "/title").set("Tên mới"), false);
    await check("35. Chặn host sửa locked khi phòng đã đóng", hostDb.ref(room + "/locked").set(true), false);
    await check("36. Chặn host giải phóng slot activeGuestUid khi phòng đã đóng", hostDb.ref(room + "/activeGuestUid").set(""), false);
    await check("37. Chặn thành viên tự rời khi phòng đã đóng", loserDb.ref(member + loserUid).remove(), false);
    await check("38. Chặn chủ phòng xóa rooms trước khi dọn 3 nhánh phụ", hostDb.ref(room).remove(), false);
    await check("39. Chủ phòng dọn join_requests", hostDb.ref("join_requests/" + roomId).remove(), true);
    await check("40. Chủ phòng dọn room_members", hostDb.ref(member.slice(0, -1)).remove(), true);
    await check("41. Chủ phòng dọn webrtc_signaling và xóa hẳn rooms/{roomId}",
      hostDb.ref("webrtc_signaling/" + roomId).remove().then(() => hostDb.ref(room).remove()), true);

    console.log("\\nXÁC NHẬN EMULATOR: " + passedAssertions + "/" + totalAssertions + " ASSERTIONS PASSED!");
  } finally {
    await testEnv.cleanup();
  }
})();
