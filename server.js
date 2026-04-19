const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── PESAPAL CONFIG (replace with your live keys before going live) ───────────
const PESAPAL_CONSUMER_KEY = "qkio1BGGYAXTu2JOfm7XSXNruoZsaWER";
const PESAPAL_CONSUMER_SECRET = "osGQ364R49cXKeOYSpaOnT69R25mwywU";
const PESAPAL_BASE_URL = "https://pay.pesapal.com/v3"; // LIVE / production

// Your server's public URL — replace this with your actual deployed URL
// e.g. "https://your-app.replit.app"
const SERVER_PUBLIC_URL = process.env.SERVER_PUBLIC_URL || "https://your-app.replit.app";

const CALLBACK_URL = `${SERVER_PUBLIC_URL}/payment/callback`;
const IPN_URL = `${SERVER_PUBLIC_URL}/payment/ipn`;
const CANCELLATION_URL = `${SERVER_PUBLIC_URL}/payment/cancelled`;
// ─────────────────────────────────────────────────────────────────────────────

let cachedToken = null;
let tokenExpiry = null;
let registeredIpnId = null;

// In-memory store for receipts (use a DB in production)
const receipts = {};

// ─── AUTH: Get Pesapal access token ──────────────────────────────────────────
async function getToken() {
  const now = new Date();
  if (cachedToken && tokenExpiry && now < tokenExpiry) {
    return cachedToken;
  }

  const response = await axios.post(
    `${PESAPAL_BASE_URL}/api/Auth/RequestToken`,
    {
      consumer_key: PESAPAL_CONSUMER_KEY,
      consumer_secret: PESAPAL_CONSUMER_SECRET,
    },
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    }
  );

  const data = response.data;
  if (data.error) {
    const e = new Error(typeof data.error === "string" ? data.error : data.error.message || "Pesapal auth error");
    e.pesapalError = data.error;
    e.pesapalResponse = data;
    throw e;
  }

  cachedToken = data.token;
  // Expire 30 seconds before actual expiry to be safe
  tokenExpiry = new Date(new Date(data.expiryDate).getTime() - 30000);
  return cachedToken;
}

// ─── IPN: Register IPN URL (run once on startup) ──────────────────────────────
async function registerIPN() {
  try {
    const token = await getToken();
    const response = await axios.post(
      `${PESAPAL_BASE_URL}/api/URLSetup/RegisterIPN`,
      {
        url: IPN_URL,
        ipn_notification_type: "GET",
      },
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const data = response.data;
    if (data.error) {
      console.error("IPN registration error:", data.error);
      return;
    }
    registeredIpnId = data.ipn_id;
    console.log("IPN registered successfully. IPN ID:", registeredIpnId);
  } catch (err) {
    console.error("Failed to register IPN:", err.message);
  }
}

// ─── GET IPN ID (register or reuse) ──────────────────────────────────────────
async function getIpnId() {
  if (registeredIpnId) return registeredIpnId;

  const token = await getToken();
  const response = await axios.get(
    `${PESAPAL_BASE_URL}/api/URLSetup/GetIpnList`,
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    }
  );

  const list = response.data;
  if (Array.isArray(list) && list.length > 0) {
    const existing = list.find((item) => item.url === IPN_URL);
    if (existing) {
      registeredIpnId = existing.ipn_id;
      return registeredIpnId;
    }
  }

  await registerIPN();
  return registeredIpnId;
}

// ─── BUILD RECEIPT ────────────────────────────────────────────────────────────
function buildReceipt({
  merchantReference,
  orderTrackingId,
  amount,
  currency,
  status,
  paymentMethod,
  paymentAccount,
  createdDate,
}) {
  return {
    receipt: {
      receiptNumber: merchantReference,
      orderTrackingId,
      amount: parseFloat(amount).toFixed(2),
      currency,
      status,
      paymentMethod: paymentMethod || "Mobile Money",
      paymentAccount: paymentAccount || "",
      date: createdDate || new Date().toISOString(),
      message: status === "COMPLETED"
        ? "Payment successful. Thank you!"
        : status === "FAILED"
        ? "Payment was not completed."
        : "Payment is being processed.",
    },
  };
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────

// Health check
app.get("/", (req, res) => {
  res.json({ status: "Pesapal payment server is running" });
});

// POST /payment/initiate
// Frontend sends { amount, currency?, description?, phone? }
// Server creates Pesapal order and returns redirect_url
app.post("/payment/initiate", async (req, res) => {
  try {
    const {
      amount,
      currency = "ZMW",
      description = "Payment",
      phone = "",
    } = req.body;

    if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      return res.status(400).json({
        success: false,
        error: { type: "validation_error", code: "INVALID_AMOUNT", message: "A valid amount is required." },
      });
    }

    const token = await getToken();
    const ipnId = await getIpnId();

    if (!ipnId) {
      return res.status(500).json({
        success: false,
        error: { type: "ipn_error", code: "IPN_NOT_REGISTERED", message: "IPN URL is not registered with Pesapal yet. Try again in a moment." },
      });
    }

    const merchantReference = `ZM-${uuidv4().replace(/-/g, "").substring(0, 12).toUpperCase()}`;

    const orderPayload = {
      id: merchantReference,
      currency,
      amount: parseFloat(amount),
      description: description.substring(0, 100),
      callback_url: CALLBACK_URL,
      cancellation_url: CANCELLATION_URL,
      notification_id: ipnId,
      billing_address: {
        phone_number: phone || "0000000000",
        country_code: "ZM",
        first_name: "Customer",
        middle_name: "",
        last_name: "",
      },
    };

    const orderResponse = await axios.post(
      `${PESAPAL_BASE_URL}/api/Transactions/SubmitOrderRequest`,
      orderPayload,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const orderData = orderResponse.data;
    if (orderData.error) {
      return res.status(400).json({
        success: false,
        error: orderData.error,
        pesapal_response: orderData,
      });
    }

    // Store order metadata for receipt generation later
    receipts[orderData.order_tracking_id] = {
      merchantReference,
      orderTrackingId: orderData.order_tracking_id,
      amount,
      currency,
      description,
      status: "PENDING",
      createdDate: new Date().toISOString(),
    };

    res.json({
      success: true,
      message: "Payment order created successfully. Redirect the customer to redirect_url.",
      redirect_url: orderData.redirect_url,
      order_tracking_id: orderData.order_tracking_id,
      merchant_reference: merchantReference,
      pesapal_response: orderData,
    });
  } catch (err) {
    const pesapalError = err.response?.data;
    console.error("Initiate payment error:", pesapalError || err.message);
    res.status(err.response?.status || 500).json({
      success: false,
      error: pesapalError?.error || {
        type: "server_error",
        code: err.code || "UNKNOWN",
        message: err.message || "Failed to initiate payment.",
      },
      pesapal_response: pesapalError || null,
    });
  }
});

// GET /payment/callback
// Pesapal redirects user here after payment; returns receipt to frontend
app.get("/payment/callback", async (req, res) => {
  const { OrderTrackingId, OrderMerchantReference } = req.query;

  if (!OrderTrackingId) {
    const errPayload = { success: false, error: { type: "validation_error", code: "MISSING_TRACKING_ID", message: "Missing OrderTrackingId in callback." } };
    return res.redirect(`${SERVER_PUBLIC_URL}/payment/error?data=${encodeURIComponent(JSON.stringify(errPayload))}`);
  }

  try {
    const token = await getToken();

    const statusResponse = await axios.get(
      `${PESAPAL_BASE_URL}/api/Transactions/GetTransactionStatus?orderTrackingId=${OrderTrackingId}`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const statusData = statusResponse.data;

    if (statusData.error && (typeof statusData.error === "object") && statusData.error.message) {
      const errPayload = { success: false, error: statusData.error, pesapal_response: statusData };
      return res.redirect(`${SERVER_PUBLIC_URL}/payment/error?data=${encodeURIComponent(JSON.stringify(errPayload))}`);
    }

    const orderInfo = receipts[OrderTrackingId] || {};
    const paymentStatus =
      statusData.payment_status_description ||
      statusData.status_code ||
      "UNKNOWN";

    const receiptData = buildReceipt({
      merchantReference: OrderMerchantReference || orderInfo.merchantReference || "N/A",
      orderTrackingId: OrderTrackingId,
      amount: statusData.amount || orderInfo.amount || 0,
      currency: statusData.currency || orderInfo.currency || "ZMW",
      status: paymentStatus,
      paymentMethod: statusData.payment_method || "",
      paymentAccount: statusData.payment_account || "",
      createdDate: statusData.created_date || orderInfo.createdDate,
    });

    // Update stored status
    if (receipts[OrderTrackingId]) {
      receipts[OrderTrackingId].status = paymentStatus;
      receipts[OrderTrackingId].receipt = receiptData.receipt;
    }

    const successPayload = {
      success: paymentStatus === "COMPLETED",
      message: receiptData.receipt.message,
      ...receiptData,
      pesapal_response: statusData,
    };
    return res.redirect(`${SERVER_PUBLIC_URL}/payment/success?data=${encodeURIComponent(JSON.stringify(successPayload))}`);
  } catch (err) {
    const pesapalError = err.response?.data || err.pesapalResponse;
    console.error("Callback error:", pesapalError || err.message);
    const errPayload = {
      success: false,
      error: pesapalError?.error || err.pesapalError || { type: "server_error", code: err.code || "UNKNOWN", message: err.message || "Could not retrieve payment status" },
      pesapal_response: pesapalError || null,
    };
    return res.redirect(`${SERVER_PUBLIC_URL}/payment/error?data=${encodeURIComponent(JSON.stringify(errPayload))}`);
  }
});

// GET /payment/ipn
// Pesapal pings this URL on payment status change
app.get("/payment/ipn", async (req, res) => {
  const { OrderTrackingId, OrderMerchantReference, OrderNotificationType } = req.query;
  console.log("IPN received:", { OrderTrackingId, OrderMerchantReference, OrderNotificationType });

  if (!OrderTrackingId) {
    return res.status(400).json({ error: "Missing OrderTrackingId." });
  }

  try {
    const token = await getToken();

    const statusResponse = await axios.get(
      `${PESAPAL_BASE_URL}/api/Transactions/GetTransactionStatus?orderTrackingId=${OrderTrackingId}`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const statusData = statusResponse.data;
    const paymentStatus = statusData.payment_status_description || "UNKNOWN";

    if (receipts[OrderTrackingId]) {
      receipts[OrderTrackingId].status = paymentStatus;
    }

    console.log(`IPN processed. Order ${OrderTrackingId} status: ${paymentStatus}`);
    res.status(200).json({ orderNotificationType: "IPNCHANGE", orderTrackingId: OrderTrackingId, status: "200" });
  } catch (err) {
    console.error("IPN error:", err.response?.data || err.message);
    res.status(500).json({ error: "IPN processing failed." });
  }
});

// POST /payment/ipn (in case Pesapal sends POST)
app.post("/payment/ipn", async (req, res) => {
  const { OrderTrackingId, OrderMerchantReference, OrderNotificationType } = req.body;
  console.log("IPN POST received:", { OrderTrackingId, OrderMerchantReference, OrderNotificationType });

  if (!OrderTrackingId) {
    return res.status(400).json({ error: "Missing OrderTrackingId." });
  }

  try {
    const token = await getToken();

    const statusResponse = await axios.get(
      `${PESAPAL_BASE_URL}/api/Transactions/GetTransactionStatus?orderTrackingId=${OrderTrackingId}`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const statusData = statusResponse.data;
    const paymentStatus = statusData.payment_status_description || "UNKNOWN";

    if (receipts[OrderTrackingId]) {
      receipts[OrderTrackingId].status = paymentStatus;
    }

    console.log(`IPN POST processed. Order ${OrderTrackingId} status: ${paymentStatus}`);
    res.status(200).json({ orderNotificationType: "IPNCHANGE", orderTrackingId: OrderTrackingId, status: "200" });
  } catch (err) {
    console.error("IPN POST error:", err.response?.data || err.message);
    res.status(500).json({ error: "IPN processing failed." });
  }
});

// GET /payment/status/:orderTrackingId
// Frontend can poll this to check payment status and get receipt
app.get("/payment/status/:orderTrackingId", async (req, res) => {
  const { orderTrackingId } = req.params;

  try {
    const token = await getToken();

    const statusResponse = await axios.get(
      `${PESAPAL_BASE_URL}/api/Transactions/GetTransactionStatus?orderTrackingId=${orderTrackingId}`,
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const statusData = statusResponse.data;
    const orderInfo = receipts[orderTrackingId] || {};
    const paymentStatus = statusData.payment_status_description || "UNKNOWN";

    const receiptData = buildReceipt({
      merchantReference: orderInfo.merchantReference || statusData.merchant_reference || "N/A",
      orderTrackingId,
      amount: statusData.amount || orderInfo.amount || 0,
      currency: statusData.currency || orderInfo.currency || "ZMW",
      status: paymentStatus,
      paymentMethod: statusData.payment_method || "",
      paymentAccount: statusData.payment_account || "",
      createdDate: statusData.created_date || orderInfo.createdDate,
    });

    if (statusData.error && typeof statusData.error === "object" && statusData.error.message) {
      return res.status(400).json({ success: false, error: statusData.error, pesapal_response: statusData });
    }

    res.json({
      success: paymentStatus === "COMPLETED",
      message: receiptData.receipt.message,
      ...receiptData,
      pesapal_response: statusData,
    });
  } catch (err) {
    const pesapalError = err.response?.data || err.pesapalResponse;
    console.error("Status check error:", pesapalError || err.message);
    res.status(err.response?.status || 500).json({
      success: false,
      error: pesapalError?.error || err.pesapalError || { type: "server_error", code: err.code || "UNKNOWN", message: err.message || "Failed to retrieve payment status" },
      pesapal_response: pesapalError || null,
    });
  }
});

// GET /payment/cancelled
// Pesapal redirects here if user cancels
app.get("/payment/cancelled", (req, res) => {
  res.redirect(`${SERVER_PUBLIC_URL}/payment/cancelled-page`);
});

// ─── START SERVER ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Pesapal payment server running on port ${PORT}`);
  console.log(`Callback URL: ${CALLBACK_URL}`);
  console.log(`IPN URL:      ${IPN_URL}`);
  await registerIPN();
});
