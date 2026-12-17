// Hashes recorded from the 8-token pipeline before the CJK path existed. Any
// text fingerprinted today must keep producing exactly these values: stored
// fingerprints are only comparable while they do. Never update a value here to
// make a change pass.
import { describe, it, expect } from "vitest";
import { computeFingerprint, conversationKey } from "./index.js";

const SALT = "pinned-hash-salt-0123456789abcdef";

// Deterministic lowercase words with no digits (digit runs would collapse).
const word = (i: number): string => {
  let s = "";
  for (let n = i + 26 ** 3; n > 0; n = Math.floor(n / 26)) s += String.fromCharCode(97 + (n % 26));
  return s;
};

/** Texts the 8-token gate accepts. */
const PASSING: Record<string, string> = {
  english: "write a python function that reads a csv file and prints the average of each column",
  digits: "invoice 4821 dated 2026-11-03 totals 17 items at 9 dollars each, ref AB123456",
  mixedCasePunctuation: 'Hello, WORLD!! This is -- a "Mixed-Case" sentence; with (punctuation)... Right?',
  spacedChinese: "请 帮我 写 一封 邮件 给 我的 老板 说明 项目 进度",
  spacedKorean: "오늘 회의 자료를 정리해서 팀장님께 이메일로 보내 주시면 감사하겠습니다 부탁드립니다",
  spacedJapanese: "今日 の 会議 の 資料 を まとめて チーム に メール で 送って ください",
  mixedCjkEnglish: "Please translate 这段 话 into English and keep the 语气 formal for our client",
  emoji: "🚀 launch 🎉 party 🔥 tonight 😀 bring 🍕 snacks",
  overByteCap: Array.from({ length: 8000 }, (_, i) => word(i)).join(" "),
  headThenHugeHanRun: "alpha beta gamma delta epsilon zeta eta theta " + "汉".repeat(20000),
};

/** Texts without CJK that the 8-token gate rejects. */
const TOO_SHORT: Record<string, string> = {
  empty: "",
  sevenEnglishWords: "seven english words are not quite enough",
  emojiRun: "🚀🎉🔥😀🍕👍💯✨🙏🎯🧠⚡🚀🎉🔥😀🍕👍💯✨🙏🎯🧠⚡",
  sevenSpacedEmoji: "🚀 🎉 🔥 😀 🍕 👍 💯",
  asciiPunctuation: "!!! ??? ... --- ;;; ::: ///",
  fullwidthPunctuation: "。「」！？、。「」！？、。「」！？、。「」！？、",
};

/** Only conversation_key is pinned here: it is a function of the text alone. */
const KEY_ONLY: Record<string, string> = {
  unspacedChinese: "请帮我写一封邮件给我的老板说明项目进度",
  unspacedJapanese: "今日の会議の資料をまとめてメールで送ってください",
};

const EXPECTED = {
  "english": {
    "tooShort": false,
    "simhash": "92a5e8538f6ce18c",
    "exactHash": "d66881040a5a57e9",
    "minhashB64": "QH0EgBFX1xhCQUe6KrCdKuTmu9mP+UWNdrbc+DKRdbOs2KNXgxiYAK960FVpQxITOrSbcsnSiRTsIZoZbQYpSsIQPZXFMFkPOs/hEFnL/GMJoh3keQXk2/6QBsVqRoCJpTBoPpaD1jjR0elBMMwJs70j0NF02ZY181adDXyFu0k=",
    "bandKeys": [
      "5302367641599821846",
      "553148902538243552",
      "8207014914412564764",
      "-1881989668736641854",
      "6316408264555954874",
      "-1650518664355938169",
      "7802083350200748594",
      "-8830231669171858124",
      "-4971915118643473426",
      "-8889080310441718761",
      "-6083477602628843322",
      "-9076618828957532052",
      "-5616341379432549346",
      "-4559740809906420009",
      "7886992707836076762",
      "-5387820247398004521"
    ],
    "simhashGlobal": "6fc14c2c852c6241",
    "conversationKey": "c_d66881040a5a57e9"
  },
  "digits": {
    "tooShort": false,
    "simhash": "78cc61c79d628bda",
    "exactHash": "1ee2fc164ff5b05c",
    "minhashB64": "/O/k8DWBGGCAoNZwc4PUBUqw/wuJ5Wek9qGzihhk5YD95ma2wOwrP5RrRZxKvwFUL9XtCjJVirSGxMvxYPFNtQQlY/D7z+jnDMvoiAl7qhq5CRElN01g3grDhR0LMgE4Z+VGHnrdxoMFAd/WQ2PRxFdzmLD7+18Vq+1gjiXlir4=",
    "bandKeys": [
      "2069842992169847699",
      "-1171139458280850738",
      "-4596489924794950414",
      "-2120165510027093074",
      "5639643346766803966",
      "-527453975248052451",
      "7157593158117998169",
      "-1646019954522108041",
      "5969480345677885541",
      "6529917914703524490",
      "-5748330251753016824",
      "-5975040692760427964",
      "-5311721960136008449",
      "-5226437291168671211",
      "2321161835498616610",
      "-3653787275913267467"
    ],
    "simhashGlobal": "11c4f597c67ec6bb",
    "conversationKey": "c_c3e7035e7e2afe23"
  },
  "mixedCasePunctuation": {
    "tooShort": false,
    "simhash": "dc2f01267e7a95d6",
    "exactHash": "ac319a77355be0cc",
    "minhashB64": "KGmmvha/ILlaPZ50UaprzczCECgqu686nRopwm2yjGDYnjWf9Olv/Rxb79b3G0p7Ok06/Wi2qvegEjk217TyVlXLUcDeqSb+T5xEpxQW1Y+7YK972fLPC6lYmZ/XzSiwg+KIzeMoeRAP2cyfhvx2GGgQRXiWIQYck6DxdoYm85Y=",
    "bandKeys": [
      "5865457745214483008",
      "1772171634572127211",
      "5338007228899555541",
      "8782381202148574177",
      "1473067128642336056",
      "1563384894243598941",
      "2133657181504319243",
      "4154797524899273344",
      "4091299211891223326",
      "5147494434442074212",
      "-2360487952734869758",
      "6532531934792655881",
      "-2561908262775433892",
      "2314782932434667708",
      "-3152139323452130947",
      "9032150114502679304"
    ],
    "simhashGlobal": "a3179b70ea0de7da",
    "conversationKey": "c_ac319a77355be0cc"
  },
  "spacedChinese": {
    "tooShort": false,
    "simhash": "fd8df8728da08523",
    "exactHash": "c3aae7180fb4d239",
    "minhashB64": "1TXvTTMGXqOKCQjSTQcvOIKzpD0ex8rNEENxUwOMXdQYo1P5HJYoR8pEDNptrlOVTSCCvLp6QDDSQ03EzZy1KoD8VGPmrn6IjJHi0RuZUGFzIKp+rQRknngsh7Q4WDJOlHkHCzQWwRawjyUPDv+Ap+vAiDE1Us5Xt6lb1j6NEhU=",
    "bandKeys": [
      "-6685052210574441077",
      "8765513315826366424",
      "-7241937180409309135",
      "-8679742346564143665",
      "-5050792895674677477",
      "-6324284385573334241",
      "-2309040915981600390",
      "8917355333496914932",
      "-5653525432744752073",
      "7534479687512099588",
      "-2111515021399556414",
      "-5851187895464239645",
      "-1248036930048622925",
      "3769198303925018854",
      "4062805010869638106",
      "-6497537182730079451"
    ],
    "simhashGlobal": "20a980998227bacb",
    "conversationKey": "c_c3aae7180fb4d239"
  },
  "spacedKorean": {
    "tooShort": false,
    "simhash": "6129a12ed3a1848b",
    "exactHash": "4d7c019543f0e2ae",
    "minhashB64": "Xwp8PysFnV22mu7aTXkba8mtrBAGb82rOb/Hm0pJ9ZkF4fbSBXHL6cJ0zU4BzjqXYyKvCw0VjC+CYmv/9xDqBY/j0QwYtbvTqjiulKFgt5862UsQqYdVbA7VP4fMEZsrG5jti3WS7jomepHtT+Ji2cIfpOp6/mHXzwDVhXV9wCU=",
    "bandKeys": [
      "2527633365495988826",
      "7179832129493619119",
      "-7123672527905392220",
      "-5163301484451720791",
      "-2809028093872163337",
      "-943398977177279026",
      "-6417566992262889216",
      "7785798752769562215",
      "-1980969530040943241",
      "-3355668841169639574",
      "7863050301247687084",
      "-6759717028902812413",
      "-5644918995683143308",
      "-2817780712369678812",
      "4578053910270400169",
      "4986731423334357334"
    ],
    "simhashGlobal": "341100742c24910d",
    "conversationKey": "c_4d7c019543f0e2ae"
  },
  "spacedJapanese": {
    "tooShort": false,
    "simhash": "abedeb7fb8254540",
    "exactHash": "bb8069b9cb0ed1d0",
    "minhashB64": "bwwhV9y4Jbm1l5ko4NbYeHu1vyGVZ8dhVuT6L8+ysp9mKBFLHdJr+V9Mqyn8YTeN4ez9yUcDvN1cvOvM+7nRjC01ZshNglHOusFC9D8E5BbwWEEaNJ/m2QspgZjPzMoz9Ux7zagfa42atEWfOFHMUhPtgmWpkIJGJ8v5ZlXErGk=",
    "bandKeys": [
      "-8407345840483547297",
      "3226874119135232297",
      "-2610440026582033614",
      "2603135105607505238",
      "3513419701184586070",
      "-1080164232079458323",
      "2109396444236756726",
      "6912015823100223714",
      "1079528704603689390",
      "-2428330162183376324",
      "2075208372277381674",
      "1003787120893570225",
      "-1242813667293628091",
      "-1784739461737540894",
      "3198883856346263468",
      "4934593347212118758"
    ],
    "simhashGlobal": "8e3fb985b0146d02",
    "conversationKey": "c_bb8069b9cb0ed1d0"
  },
  "mixedCjkEnglish": {
    "tooShort": false,
    "simhash": "4883b0a9b01caba1",
    "exactHash": "0c656ae612b94056",
    "minhashB64": "+z6W49JVgKB8ejhs4R3zUa9NBKNqjoyARS0887yafbj0P7XtmQEPDMiewDdTbh7xSKUX3WESrmehEr31jxU54Tlv28OcUEqdU6zpcRvICcIQruCVEdRqmLoJAp5pu3paBURr8sAzxrJxRATfQAchy2F/WK+8mjEhI5kTWQCZFcU=",
    "bandKeys": [
      "8416153060212138976",
      "2089440769071879974",
      "-2893880897242292357",
      "6024782071420203730",
      "2565027075255742552",
      "-2690167748541916270",
      "-8241331837758959447",
      "1275073562095071245",
      "3428423951237644376",
      "-8134150233874677875",
      "-799079628450839773",
      "-6124918971661732599",
      "5692107087310947900",
      "-1312798999805070184",
      "5819293737997876492",
      "-8694258655408255008"
    ],
    "simhashGlobal": "66c04401251a1952",
    "conversationKey": "c_0c656ae612b94056"
  },
  "emoji": {
    "tooShort": false,
    "simhash": "c105819d12169008",
    "exactHash": "20494ad91cb1cf39",
    "minhashB64": "bTHdGzyVHZcbPjd0p4Qh786dLtn7NMJ8poEY5KcJPyA/zZtakLkoJ0AWuZa+6jfsrT+541boDOhSFmgJXRUIpjHssVwpjRyLpxA+wUNOOBdupVKySWjNmqu1+Wwp/nWbyVwF9xJRuIRm3qZNP8qv4FAI50nH3cEnKTNe8xVI8Oc=",
    "bandKeys": [
      "-3173277184002433479",
      "6407907683712665988",
      "-6310810047634087630",
      "-6760532291939146082",
      "-4460726771440954617",
      "6742608610678440456",
      "3583848983104857179",
      "-8838171973844854816",
      "-2047850755270845933",
      "-5140954242370589024",
      "849284135581434891",
      "-9088040045687584371",
      "4407582751112017223",
      "8883729165180268189",
      "-5829867758704001886",
      "-91315722601141686"
    ],
    "simhashGlobal": "51fa31301ac8e077",
    "conversationKey": "c_20494ad91cb1cf39"
  },
  "overByteCap": {
    "tooShort": false,
    "simhash": "2f5db7e658063895",
    "exactHash": "b5844337f79cd8ad",
    "minhashB64": "P7uN2Bjfm1BLSUSfS6xyiotV7/PxhFDoRGNT3VFkh5CtxvooeMPmPx7WTh7IXSsQDBD7R+FeCnFKUFwzzJDO/KOX026fOjCD4tWU2Wr2ypEgehohdEom43HQyXoRiojU6h7CRrJMafe4ETyrsTzifLxKfyyJ62zfhJGriTVgq5g=",
    "bandKeys": [
      "2840464157965188587",
      "-2648124425475719029",
      "-6534618978582270149",
      "6271730867645836658",
      "-4331270410150174747",
      "3684247156593826989",
      "-6448031376103389080",
      "-3296423489402958943",
      "-328386545329564241",
      "-7404973217677933340",
      "-1312962916331244739",
      "-223846358471948433",
      "-2568192646272218648",
      "-544244915052468975",
      "270254394103120050",
      "5735117061624542492"
    ],
    "simhashGlobal": "ff5432e1eccd6b0d",
    "conversationKey": "c_b5844337f79cd8ad"
  },
  "headThenHugeHanRun": {
    "tooShort": false,
    "simhash": "2db4404409090815",
    "exactHash": "aeed3a894e5aebbc",
    "minhashB64": "9/oBjCBPcPFg/BnwQc+LMlqlWh98yr5si81SoqrVOREjBU0ftd4LwlqfqDEbVirsFrT6OYo1gjJbGax6bO+u96qVjqw1D/QGB4PoXknrthSazEOPUgZB0aGkyQT9f3v+49jXjnJ2bkm12ggwZITt5e+w0Ks31gY6TX2tk+0fN4A=",
    "bandKeys": [
      "-4866584186759037093",
      "-6070794013774637897",
      "279927447951594744",
      "-1319574638687045704",
      "-2602093477600093155",
      "-3333141186391695332",
      "-8524559986600441010",
      "-3587407824580724358",
      "-6919421180854452539",
      "-4245188583796172489",
      "-2621984630550265712",
      "7304365866343505157",
      "6024568353790523669",
      "8692261881208371296",
      "-2570074536770488278",
      "8163421711734935710"
    ],
    "simhashGlobal": "60d81502cfd0feb6",
    "conversationKey": "c_aeed3a894e5aebbc"
  }
} as const;

const EXPECTED_KEYS = {
  "empty": "c_53e8671d1fa968bf",
  "sevenEnglishWords": "c_5d358e9e1f1f468a",
  "emojiRun": "c_15f2b2c239bd835d",
  "sevenSpacedEmoji": "c_072effcbb5c233f6",
  "asciiPunctuation": "c_172b0681cc4d61d2",
  "fullwidthPunctuation": "c_87b40d22f338da8d",
  "unspacedChinese": "c_9d4852308fc4cf0d",
  "unspacedJapanese": "c_7cec239a75938bfa"
} as const;

const opts = { minHash: true, global: true };

describe("pinned fingerprints", () => {
  for (const [name, want] of Object.entries(EXPECTED)) {
    it(name, () => {
      const text = PASSING[name]!;
      const { conversationKey: key, ...fingerprint } = want;
      expect(computeFingerprint(text, SALT, opts)).toEqual(fingerprint);
      expect(conversationKey(text, SALT)).toBe(key);
    });
  }

  it("covers every passing input", () => {
    expect(Object.keys(EXPECTED)).toEqual(Object.keys(PASSING));
  });

  for (const [name, text] of Object.entries(TOO_SHORT)) {
    it(`${name} stays too short`, () => {
      expect(computeFingerprint(text, SALT, opts)).toEqual({ tooShort: true });
    });
  }

  for (const [name, text] of Object.entries({ ...TOO_SHORT, ...KEY_ONLY })) {
    it(`${name} keeps its conversation key`, () => {
      expect(conversationKey(text, SALT)).toBe(EXPECTED_KEYS[name as keyof typeof EXPECTED_KEYS]);
    });
  }
});
