import orderModel from "../models/orderModel.js";
import userModel from "../models/userModels.js";
import Razorpay from "razorpay";
import crypto from "crypto";

const listOrders = async (req, res) => {
    try {
        const orders = await orderModel.find({ status: { $ne: "Cancelled" } }).sort({ date: -1 });
        const populatedOrders = await Promise.all(orders.map(async (o) => {
            const orderObj = o.toObject();
            let address = orderObj.address;
            if (typeof address === "string") {
                try {
                    address = JSON.parse(address);
                    orderObj.address = address;
                } catch (e) {}
            }
            if (!address || typeof address !== "object") {
                address = {};
                orderObj.address = address;
            }

            if (!address.email && orderObj.userId) {
                try {
                    const u = await userModel.findById(orderObj.userId);
                    if (u?.email) {
                        address.email = u.email;
                        orderObj.email = u.email;
                    }
                } catch (err) {}
            } else if (address.email) {
                orderObj.email = address.email;
            }
            return orderObj;
        }));
        res.json({ success: true, data: populatedOrders });
    } catch (error) {
        console.log(error);
        res.json({ success: false, message: "Error" });
    }
};

const getUserOrders = async (req, res) => {
    try {
        const userId = req.body?.userId || req.userId;
        if (!userId) {
            return res.json({ success: false, message: "User not authenticated" });
        }

        // Look up the current user to find their registered email
        const user = await userModel.findById(userId);
        const email = user?.email?.trim()?.toLowerCase() || req.query?.email?.trim()?.toLowerCase() || req.body?.email?.trim()?.toLowerCase();

        let query = {};
        if (email) {
            // Find all user IDs associated with this same email (e.g. Customer and Admin roles)
            const usersWithSameEmail = await userModel.find({
                email: { $regex: new RegExp(`^${email}$`, "i") }
            }).select("_id");

            const allUserIds = usersWithSameEmail.map((u) => String(u._id));
            if (!allUserIds.includes(String(userId))) {
                allUserIds.push(String(userId));
            }

            // Find all orders placed under this email or by any user account with this email
            query = {
                $or: [
                    { userId: { $in: allUserIds } },
                    { "address.email": { $regex: new RegExp(`^${email}$`, "i") } }
                ],
                status: { $ne: "Cancelled" }
            };
        } else {
            query = { userId, status: { $ne: "Cancelled" } };
        }

        const orders = await orderModel.find(query).sort({ date: -1 });
        res.json({ success: true, data: orders });
    } catch (error) {
        console.log("getUserOrders error:", error);
        res.json({ success: false, message: "Error fetching user orders" });
    }
};

const razorpayKeyId = process.env.RAZORPAY_KEY_ID || "rzp_test_TiBnINgVMFIutq";
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET || "9MSzaaD044GAz1ysehpcDIyy";

const razorpay = new Razorpay({
    key_id: razorpayKeyId,
    key_secret: razorpayKeySecret
});

const placeOrder = async (req, res) => {
    try {
        const userId = req.body?.userId || req.userId;
        const { items, amount, address, paymentMethod = "razorpay", promoCode = "", discount = 0 } = req.body;

        if (!userId) {
            return res.json({ success: false, message: "Please login to place an order" });
        }

        if (!items || !items.length) {
            return res.json({ success: false, message: "Cart items are required" });
        }

        const numericAmount = Number(amount || 0);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            return res.json({ success: false, message: "Valid order amount is required" });
        }

        if (paymentMethod === "cod") {
            const newOrder = new orderModel({
                userId,
                items,
                amount: numericAmount,
                address,
                payment: false,
                paymentMethod: "cod",
                paymentStatus: "Cash on Delivery",
                status: "Food Processing",
                promoCode: String(promoCode || ""),
                discount: Number(discount || 0)
            });

            await newOrder.save();
            await userModel.findByIdAndUpdate(userId, { cartData: {} });

            return res.json({
                success: true,
                paymentMethod: "cod",
                paymentStatus: "Cash on Delivery",
                orderId: newOrder._id,
                message: "Order placed successfully (Cash on Delivery)"
            });
        }

        // For online payment, create ONLY the Razorpay order first.
        // The food order is created in MongoDB only after Razorpay payment succeeds & is verified.
        try {
            const totalAmount = Math.max(100, Math.round(numericAmount * 100));

            const razorpayOrder = await razorpay.orders.create({
                amount: totalAmount,
                currency: "INR",
                receipt: `rcpt_${String(userId).slice(-8)}_${Date.now()}`,
                notes: {
                    userId,
                    address: typeof address === "object" ? JSON.stringify(address) : String(address || "")
                }
            });

            return res.json({
                success: true,
                paymentMethod: "razorpay",
                key: razorpayKeyId,
                order: {
                    id: razorpayOrder.id,
                    amount: razorpayOrder.amount,
                    currency: razorpayOrder.currency
                }
            });
        } catch (rzpError) {
            console.error("Razorpay order creation error:", rzpError.message || rzpError);
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Payment Failed: Unable to initialize Razorpay payment. Your order was not placed."
            });
        }

    } catch (error) {
        console.log("placeOrder error:", error);
        res.json({ success: false, message: error.message || "Failed to place order" });
    }
};

// Verify Razorpay payment and create order ONLY if payment is successful
const verifyOrder = async (req, res) => {
    try {
        const userId = req.body?.userId || req.userId;
        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            items,
            amount,
            address,
            promoCode = "",
            discount = 0
        } = req.body;

        if (!userId) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Please login to verify payment and place your order"
            });
        }

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Payment Failed: Missing Razorpay payment details. Order was not placed."
            });
        }

        if (!items || !items.length) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Cart items are required to complete the order"
            });
        }

        // 1. Cryptographically verify Razorpay signature
        const generatedSignature = crypto
            .createHmac("sha256", razorpayKeySecret)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        const isSignatureValid =
            generatedSignature.length === String(razorpay_signature).length &&
            crypto.timingSafeEqual(
                Buffer.from(generatedSignature, "utf8"),
                Buffer.from(String(razorpay_signature), "utf8")
            );

        if (!isSignatureValid) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Payment Failed: Razorpay signature verification failed. Order was not placed."
            });
        }

        // 2. Verify payment status directly with Razorpay API
        const rzpPayment = await razorpay.payments.fetch(razorpay_payment_id);
        if (!rzpPayment || rzpPayment.order_id !== razorpay_order_id) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Payment Failed: Payment does not match Razorpay order. Order was not placed."
            });
        }

        if (rzpPayment.status !== "captured" && rzpPayment.status !== "authorized") {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: `Payment Failed: Razorpay reported status "${rzpPayment.status}". Order was not placed.`
            });
        }

        const expectedPaise = Math.max(100, Math.round(Number(amount || 0) * 100));
        if (Number(rzpPayment.amount) !== expectedPaise) {
            return res.json({
                success: false,
                paymentStatus: "Payment Failed",
                message: "Payment Failed: Paid amount does not match order total. Order was not placed."
            });
        }

        // Prevent duplicate order creation on retried verify calls
        const existingOrder = await orderModel.findOne({ razorpayOrderId: razorpay_order_id });
        if (existingOrder) {
            return res.json({
                success: true,
                orderId: existingOrder._id,
                payment: true,
                paymentStatus: "Payment Done",
                paymentMethod: "razorpay",
                message: "Payment Done! Order confirmed."
            });
        }

        // 3. Create order and clear user cart only after verified Razorpay payment
        const newOrder = new orderModel({
            userId,
            items,
            amount: Number(amount || 0),
            address,
            payment: true,
            paymentMethod: "razorpay",
            paymentStatus: "Payment Done",
            razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id,
            status: "Food Processing",
            promoCode: String(promoCode || ""),
            discount: Number(discount || 0)
        });

        await newOrder.save();
        await userModel.findByIdAndUpdate(userId, { cartData: {} });

        return res.json({
            success: true,
            orderId: newOrder._id,
            payment: true,
            paymentStatus: "Payment Done",
            paymentMethod: "razorpay",
            message: "Payment Done! Order placed successfully."
        });
    } catch (error) {
        console.error("verifyOrder error:", error.message || error);
        return res.json({
            success: false,
            paymentStatus: "Payment Failed",
            message: "Payment Failed: Unable to verify payment with Razorpay. Order was not placed."
        });
    }
};

// api for updating order status
const updateStatus = async (req, res) => {
    try {
        const { orderId, status } = req.body;
        if (!orderId) {
            return res.json({ success: false, message: "orderId is required" });
        }
        if (status === "Cancelled") {
            await orderModel.findByIdAndDelete(orderId);
            return res.json({ success: true, message: "Order Cancelled and Removed" });
        }
        await orderModel.findByIdAndUpdate(orderId, { status });
        res.json({ success: true, message: "Status Updated" });
    } catch (error) {
        console.log(error);
        res.json({ success: false, message: "Error" });
    }
};

// api for cancelling order
const cancelOrder = async (req, res) => {
    try {
        const { orderId } = req.body;
        if (!orderId) {
            return res.json({ success: false, message: "orderId is required" });
        }
        await orderModel.findByIdAndDelete(orderId);
        res.json({ success: true, message: "Order Cancelled and Removed" });
    } catch (error) {
        console.log(error);
        res.json({ success: false, message: "Error" });
    }
};

export { placeOrder, verifyOrder, listOrders, getUserOrders, updateStatus, cancelOrder };